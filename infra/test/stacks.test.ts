import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Match } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { RATE_LIMITS } from '../lib/waf.ts';
import { resourcesOf, synthAll } from './helpers.ts';

const built = synthAll();

describe.each(built.map((b) => [b.label, b] as const))('stage %s', (_name, b) => {
  const { mainT, edgeT, stage } = b;
  let json: string;
  beforeAll(() => {
    json = JSON.stringify(mainT.toJSON());
  });

  it('creates no owned notification topic or budget consumers', () => {
    for (const type of [
      'AWS::SNS::Topic',
      'AWS::SNS::TopicPolicy',
      'AWS::SNS::Subscription',
      'AWS::Budgets::Budget',
    ]) {
      mainT.resourceCountIs(type, 0);
    }
  });

  it('IAM and Events tags have unique keys ignoring case', () => {
    for (const template of [mainT, edgeT, b.zoneT].filter((t) => t !== undefined)) {
      for (const type of [
        'AWS::IAM::Role',
        'AWS::IAM::Policy',
        'AWS::IAM::ManagedPolicy',
        'AWS::Events::Rule',
      ]) {
        for (const resource of resourcesOf(template, type)) {
          const tags = (resource.Properties?.Tags ?? []) as { Key: string; Value: string }[];
          const keys = tags.map((t) => t.Key.toLowerCase());
          expect(new Set(keys).size).toBe(keys.length);
        }
      }
    }
  });

  it('table: on-demand, TTL, no PITR, no stream, deletion protection, sparse files GSI', () => {
    mainT.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'purgeAt', Enabled: true },
      StreamSpecification: Match.absent(),
      Replicas: [
        Match.objectLike({
          DeletionProtectionEnabled: true,
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
        }),
      ],
      GlobalSecondaryIndexes: [
        Match.objectLike({
          IndexName: 'sweep-due',
          KeySchema: [
            { AttributeName: 'sweepPart', KeyType: 'HASH' },
            { AttributeName: 'sweepAt', KeyType: 'RANGE' },
          ],
        }),
      ],
    });
    expect(resourcesOf(mainT, 'AWS::DynamoDB::GlobalTable')).toHaveLength(1);
  });

  it('files bucket: private, unversioned, 31-day backstop, CORS limited to the site', () => {
    mainT.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `brix-share-${stage.name}-files-${stage.filesBucketSuffix}`,
      CorsConfiguration: {
        CorsRules: [
          {
            AllowedOrigins: stage.customDomain
              ? [`https://${stage.domainName}`]
              : [
                  Match.objectLike({
                    'Fn::Join': [
                      '',
                      [
                        'https://',
                        { 'Fn::GetAtt': [Match.stringLikeRegexp('^Distribution'), 'DomainName'] },
                      ],
                    ],
                  }),
                ],
            AllowedMethods: ['PUT', 'GET'],
            AllowedHeaders: ['content-type'],
            MaxAge: 300,
          },
        ],
      },
      VersioningConfiguration: Match.absent(),
      LoggingConfiguration: Match.absent(),
      ReplicationConfiguration: Match.absent(),
      ObjectLockEnabled: Match.absent(),
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LifecycleConfiguration: {
        Rules: Match.arrayWith([Match.objectLike({ ExpirationInDays: 31, Status: 'Enabled' })]),
      },
    });
  });

  it('access log bucket expires logs after 30 days', () => {
    mainT.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 30 })] },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'ObjectWriter' }] },
    });
  });

  it('static bucket only accepts writes from the web deploy role and keeps versions', () => {
    const policies = resourcesOf(mainT, 'AWS::S3::BucketPolicy');
    const statements = policies.flatMap(
      (p) => (p.Properties!.PolicyDocument as { Statement: Record<string, unknown>[] }).Statement,
    );
    const onlyRole = statements.find((s) => s.Sid === 'OnlyWebDeployRoleWrites');
    expect(onlyRole).toMatchObject({
      Effect: 'Deny',
      Principal: { AWS: '*' },
      Action: 's3:PutObject',
      Condition: {
        ArnNotEquals: {
          'aws:PrincipalArn': { 'Fn::GetAtt': [expect.stringMatching(/^WebDeployRole/), 'Arn'] },
        },
      },
    });
    expect(statements.find((s) => s.Sid === 'KeepServedVersions')).toMatchObject({
      Effect: 'Deny',
      Action: 's3:DeleteObjectVersion',
    });
    const role = resourcesOf(mainT, 'AWS::IAM::Role').find(
      (r) => r.Properties!.RoleName === `BrixShare-${stage.name}-web-deploy`,
    )!;
    expect(role.Properties!.AssumeRolePolicyDocument).toEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Action: 'sts:AssumeRole',
          Effect: 'Allow',
          Principal: { AWS: `arn:aws:iam::${stage.account}:root` },
          Condition: {
            ArnLike: {
              'aws:PrincipalArn': `arn:aws:iam::${stage.account}:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_AdministratorAccess_*`,
            },
          },
        },
      ],
    });
  });

  it('access logs readable only by the admin role, file objects only by the api role', () => {
    const statements = resourcesOf(mainT, 'AWS::S3::BucketPolicy').flatMap(
      (p) => (p.Properties!.PolicyDocument as { Statement: Record<string, unknown>[] }).Statement,
    );
    expect(statements.find((s) => s.Sid === 'OnlyAdminReadsAccessLogs')).toMatchObject({
      Effect: 'Deny',
      Principal: { AWS: '*' },
      Action: expect.arrayContaining(['s3:GetObject']),
      Condition: {
        ArnNotLike: {
          'aws:PrincipalArn': expect.stringContaining('AWSReservedSSO_AdministratorAccess_*'),
        },
      },
    });
    expect(statements.find((s) => s.Sid === 'OnlyApiReadsFiles')).toMatchObject({
      Effect: 'Deny',
      Principal: { AWS: '*' },
      Condition: {
        ArnNotEquals: {
          'aws:PrincipalArn': { 'Fn::GetAtt': [expect.stringMatching(/^ApiServiceRole/), 'Arn'] },
        },
      },
    });
  });

  it('no throttle alarm on the single-concurrency governor', () => {
    const names = resourcesOf(mainT, 'AWS::CloudWatch::Alarm').map((a) =>
      String(a.Properties!.AlarmName),
    );
    expect(names.some((n) => n.endsWith('-GovernorThrottles'))).toBe(false);
    expect(names.some((n) => n.endsWith('-ApiThrottles'))).toBe(true);
  });

  it('lambdas: node 24, arm64, 256 MB, reserved concurrency, no tracing, 14-day log groups', () => {
    const fns = resourcesOf(mainT, 'AWS::Lambda::Function').filter(
      (f) => (f.Properties!.Runtime as string) === 'nodejs24.x' && f.Properties!.MemorySize === 256,
    );
    expect(fns).toHaveLength(3);
    for (const f of fns) {
      expect(f.Properties!.Architectures).toEqual(['arm64']);
      expect(f.Properties!.TracingConfig).toBeUndefined();
    }
    expect(fns.map((f) => f.Properties!.ReservedConcurrentExecutions).sort()).toEqual([1, 1, 20]);
    const groups = resourcesOf(mainT, 'AWS::Logs::LogGroup');
    expect(groups).toHaveLength(3);
    for (const g of groups) expect(g.Properties!.RetentionInDays).toBe(14);
    expect(resourcesOf(mainT, 'Custom::LogRetention')).toHaveLength(0);
  });

  it('api is reachable only through CloudFront: IAM-auth function URL with OAC and scoped invoke permissions', () => {
    mainT.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'AWS_IAM' });
    mainT.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: Match.objectLike({
        OriginAccessControlOriginType: 'lambda',
        SigningBehavior: 'always',
      }),
    });
    mainT.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunctionUrl',
      Principal: 'cloudfront.amazonaws.com',
    });
    mainT.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      Principal: 'cloudfront.amazonaws.com',
      InvokedViaFunctionUrl: true,
    });
    for (const p of resourcesOf(mainT, 'AWS::Lambda::Permission')) {
      expect(p.Properties!.Principal).not.toBe('*');
    }
  });

  it('cloudfront: behaviors, TLS, WAF, logging, no distribution-wide error pages', () => {
    mainT.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: stage.customDomain ? [stage.domainName] : Match.absent(),
        DefaultRootObject: 'index.html',
        HttpVersion: 'http2and3',
        PriceClass: 'PriceClass_100',
        CustomErrorResponses: Match.absent(),
        Logging: Match.objectLike({ IncludeCookies: false, Prefix: 'cloudfront/' }),
        WebACLId: Match.anyValue(),
        ViewerCertificate: stage.customDomain
          ? Match.objectLike({
              MinimumProtocolVersion: 'TLSv1.2_2021',
              SslSupportMethod: 'sni-only',
            })
          : Match.absent(), // CloudFront default certificate until the custom domain is on
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: 'redirect-to-https',
          AllowedMethods: ['GET', 'HEAD'],
          FunctionAssociations: [Match.objectLike({ EventType: 'viewer-request' })],
        }),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: '/api/*',
            ViewerProtocolPolicy: 'https-only',
            CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
            FunctionAssociations: stage.customDomain
              ? [Match.objectLike({ EventType: 'viewer-request' })]
              : Match.absent(),
          }),
        ],
      }),
    });
  });

  it('viewer function redirects alternate hosts before rewriting and leaves the smoke-test host usable', () => {
    const functions = Object.entries(
      mainT.toJSON().Resources as Record<
        string,
        {
          Type: string;
          Properties: { FunctionCode: string };
        }
      >,
    ).filter(([, r]) => r.Type === 'AWS::CloudFront::Function');
    const [spaId, spa] = functions.find(([id]) => id.startsWith('SpaRewrite'))!;
    const api = functions.find(([id]) => id.startsWith('ApiCanonicalRedirect'));
    const code = spa.Properties.FunctionCode;
    expect(functions).toHaveLength(stage.customDomain ? 2 : 1);
    mainT.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({
          FunctionAssociations: [
            { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': [spaId, 'FunctionARN'] } },
          ],
        }),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: '/api/*',
            FunctionAssociations: stage.customDomain
              ? [
                  {
                    EventType: 'viewer-request',
                    FunctionARN: { 'Fn::GetAtt': [api![0], 'FunctionARN'] },
                  },
                ]
              : Match.absent(),
          }),
        ],
      }),
    });
    for (const host of [stage.domainName, 'distribution.cloudfront.net', 'other.example.com']) {
      for (const uri of [
        '/',
        '/s/AAAAAAAAAAAAAAAAAAAAAA',
        '/m/AAAAAAAAAAAAAAAAAAAAAA',
        '/assets/app-hash.js',
      ]) {
        const request = { uri, headers: { host: { value: host } } };
        const result = runInNewContext(`${code}; handler(event)`, {
          event: { request },
        }) as unknown;
        if (stage.customDomain && host !== stage.domainName) {
          expect(result).toEqual({
            statusCode: 301,
            statusDescription: 'Moved Permanently',
            headers: { location: { value: `https://${stage.domainName}${uri}` } },
          });
        } else {
          expect(result).toEqual({
            ...request,
            uri: uri.startsWith('/assets/') ? uri : '/index.html',
          });
        }
      }
    }
  });

  it('API viewer requests redirect alternate hosts and never rewrite canonical API paths', () => {
    if (!stage.customDomain) return;
    const resources = mainT.toJSON().Resources as Record<
      string,
      { Properties: { FunctionCode: string } }
    >;
    const code = Object.entries(resources).find(([id]) => id.startsWith('ApiCanonicalRedirect'))![1]
      .Properties.FunctionCode;
    for (const host of [stage.domainName, 'distribution.cloudfront.net']) {
      for (const uri of [
        '/api/health',
        '/api/challenge',
        '/api/secrets/AAAAAAAAAAAAAAAAAAAAAA/consume',
      ]) {
        for (const method of ['GET', 'POST', 'DELETE']) {
          const request = { uri, method, headers: { host: { value: host } }, querystring: {} };
          const result = runInNewContext(`${code}; handler(event)`, {
            event: { request },
          }) as unknown;
          expect(result).toEqual(
            host === stage.domainName
              ? request
              : {
                  statusCode: 301,
                  statusDescription: 'Moved Permanently',
                  headers: { location: { value: `https://${stage.domainName}${uri}` } },
                },
          );
          expect(request.uri).toBe(uri);
        }
      }
    }
  });

  it('static cache policy honors no-store while retaining asset caching and compression', () => {
    mainT.hasResourceProperties('AWS::CloudFront::CachePolicy', {
      CachePolicyConfig: Match.objectLike({
        MinTTL: 0,
        DefaultTTL: 86400,
        MaxTTL: 31536000,
        ParametersInCacheKeyAndForwardedToOrigin: {
          EnableAcceptEncodingGzip: true,
          EnableAcceptEncodingBrotli: true,
          CookiesConfig: { CookieBehavior: 'none' },
          HeadersConfig: { HeaderBehavior: 'none' },
          QueryStringsConfig: { QueryStringBehavior: 'none' },
        },
      }),
    });
    const resources = mainT.toJSON().Resources as Record<string, { Type: string }>;
    const id = Object.entries(resources).find(
      ([, r]) => r.Type === 'AWS::CloudFront::CachePolicy',
    )![0];
    mainT.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({ CachePolicyId: { Ref: id } }),
      }),
    });
  });

  it('api origin request policy forwards only what the API reads', () => {
    mainT.hasResourceProperties('AWS::CloudFront::OriginRequestPolicy', {
      OriginRequestPolicyConfig: Match.objectLike({
        HeadersConfig: {
          HeaderBehavior: 'whitelist',
          Headers: [
            'x-manage-token',
            'x-consume-token',
            'content-type',
            'CloudFront-Viewer-Country',
          ],
        },
        QueryStringsConfig: { QueryStringBehavior: 'none' },
        CookiesConfig: { CookieBehavior: 'none' },
      }),
    });
  });

  it('response headers: CSP with only self and the files bucket, HSTS preload, COOP, CORP, robots', () => {
    const policy = resourcesOf(mainT, 'AWS::CloudFront::ResponseHeadersPolicy')[0]!;
    const cfg = JSON.stringify(policy.Properties);
    expect(cfg).toContain("default-src 'none'; script-src 'self'; style-src 'self'");
    expect(cfg).toContain(
      "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(cfg).toContain("connect-src 'self' https://");
    expect(cfg).toContain('.s3.eu-central-1.amazonaws.com');
    expect(cfg).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
    mainT.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          StrictTransportSecurity: {
            AccessControlMaxAgeSec: 63072000,
            IncludeSubdomains: true,
            Preload: true,
            Override: true,
          },
          ReferrerPolicy: { ReferrerPolicy: 'no-referrer', Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
          ContentTypeOptions: { Override: true },
        }),
        CustomHeadersConfig: {
          Items: Match.arrayWith([
            Match.objectLike({
              Header: 'Permissions-Policy',
              Value: Match.stringLikeRegexp('camera=\\(\\)'),
            }),
            Match.objectLike({ Header: 'Cross-Origin-Opener-Policy', Value: 'same-origin' }),
            Match.objectLike({ Header: 'Cross-Origin-Resource-Policy', Value: 'same-origin' }),
            Match.objectLike({ Header: 'X-Robots-Tag', Value: 'noindex, nofollow' }),
          ]),
        },
        RemoveHeadersConfig: { Items: [{ Header: 'Server' }] },
      }),
    });
  });

  it('IAM: no scans, no wildcard actions, no s3 GetObject outside the api', () => {
    expect(json).not.toContain('dynamodb:Scan');
    const policies = resourcesOf(mainT, 'AWS::IAM::Policy');
    expect(JSON.stringify(policies)).not.toMatch(/"dynamodb:\*"|"s3:\*"|"ssm:\*"|"Action":"\*"/);
    const withGet = policies.filter((p) => JSON.stringify(p.Properties).includes('s3:GetObject'));
    expect(withGet).toHaveLength(1);
    expect(JSON.stringify(withGet[0]!.Properties!.Roles)).toContain('ApiServiceRole');
  });

  it('metrics come from log metric filters and feed the alarms', () => {
    for (const name of ['Creates', 'Consumes', 'Api5xx', 'TableItemCount']) {
      mainT.hasResourceProperties('AWS::Logs::MetricFilter', {
        MetricTransformations: [
          Match.objectLike({ MetricNamespace: `BrixShare/${stage.name}`, MetricName: name }),
        ],
      });
    }
    mainT.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: '{ $.event = "create" }',
    });
    mainT.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: '{ $.status >= 500 }',
    });
    mainT.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'Creates',
      Namespace: `BrixShare/${stage.name}`,
      Threshold: 42,
    });
    const alarms = resourcesOf(mainT, 'AWS::CloudWatch::Alarm');
    expect(alarms).toHaveLength(11);
    for (const a of alarms) {
      const props = a.Properties!;
      expect(props.AlarmName).toMatch(new RegExp(`^BrixShare-${stage.name}-[A-Za-z0-9]+$`));
      const description = String(props.AlarmDescription);
      expect(Buffer.byteLength(description, 'utf8')).toBeLessThanOrEqual(1024);
      const [human, encoded] = description.split('\n[platform-alert:v1]\n');
      expect(human!.length).toBeLessThanOrEqual(400);
      const presentation = JSON.parse(encoded!) as Record<string, unknown>;
      expect(presentation.service).toBe('Brix Share');
      for (const field of ['problem', 'customerImpact', 'affected', 'doNow', 'runbook']) {
        expect(presentation[field]).toBeTruthy();
      }
      if (
        ['CreateRateHigh', 'GovernorErrors'].some(
          (name) => props.AlarmName === `BrixShare-${stage.name}-${name}`,
        )
      ) {
        expect(presentation.cleared).toMatch(/createEnabled.*powDifficulty/);
      } else {
        expect(presentation.cleared).toBeUndefined();
      }
      expect(presentation.product).toBeUndefined();
      const runbook = String(presentation.runbook);
      expect(runbook).toMatch(
        /^https:\/\/github\.com\/InverterNetwork\/brix-share\/blob\/main\/docs\/RUNBOOK\.md#[a-z-]+$/,
      );
      const anchors = [
        ...readFileSync(new URL('../../docs/RUNBOOK.md', import.meta.url), 'utf8').matchAll(
          /^##+ (.+)$/gm,
        ),
      ].map((match) =>
        match[1]!
          .toLowerCase()
          .replace(/[^a-z0-9 -]/g, '')
          .replace(/ /g, '-'),
      );
      expect(anchors).toContain(runbook.split('#')[1]);
      expect(props.AlarmActions).toHaveLength(1);
      expect(props.OKActions).toEqual(props.AlarmActions);
      const action = (props.AlarmActions as { Ref: string }[])[0]!;
      const parameters = mainT.toJSON().Parameters as Record<string, { Default: string }>;
      expect(parameters[action.Ref]!.Default).toBe('/platform/v1/alerts/warning-topic-arn');
      expect(props.InsufficientDataActions ?? []).toEqual([]);
      expect(props.TreatMissingData).toBe('notBreaching');
      expect(props.ActionConfiguration).toEqual({
        AlarmTagsPropagation: {
          Enabled: true,
          IncludedTagKeys: ['project', 'env', 'severity'],
        },
      });
      for (const tag of props.Tags as { Key: string; Value: string }[]) {
        expect(tag.Key).toMatch(/^[\p{L}\p{N} _.:/=+@-]+$/u);
        expect(tag.Value).toMatch(/^[\p{L}\p{N} _.:/=+@-]+$/u);
      }
      expect(props.Tags).toEqual(
        expect.arrayContaining([
          { Key: 'project', Value: 'brix/share' },
          { Key: 'env', Value: stage.name },
          { Key: 'severity', Value: 'warning' },
        ]),
      );
    }
    const resources = mainT.toJSON().Resources as Record<
      string,
      { Type: string; Properties?: Record<string, unknown> }
    >;
    const createId = Object.keys(resources).find(
      (id) => resources[id]!.Properties?.AlarmName === `BrixShare-${stage.name}-CreateRateHigh`,
    )!;
    const governorId = Object.keys(resources).find(
      (id) => id.startsWith('Governor') && resources[id]!.Type === 'AWS::Lambda::Function',
    )!;
    mainT.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.cloudwatch'],
        'detail-type': ['CloudWatch Alarm State Change'],
        resources: [{ 'Fn::GetAtt': [createId, 'Arn'] }],
      },
      Targets: [
        Match.objectLike({
          Arn: { 'Fn::GetAtt': [governorId, 'Arn'] },
          RetryPolicy: { MaximumRetryAttempts: 2 },
        }),
      ],
    });
    mainT.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(15 minutes)',
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [governorId, 'Arn'] } })],
    });
  });

  it('only the Governor can publish CreateRateHigh follow-ups through regional SNS', () => {
    const params = mainT.toJSON().Parameters as Record<string, { Default: string }>;
    const ref = (name: string) => ({
      Ref: Object.keys(params).find(
        (key) => params[key]!.Default === '/platform/v1/alerts/' + name,
      )!,
    });
    const topic = ref('warning-topic-arn');
    const functions = resourcesOf(mainT, 'AWS::Lambda::Function').filter((fn) =>
      JSON.stringify(fn.Properties?.Environment ?? {}).includes('CREATE_RATE_TARGET'),
    );
    expect(functions).toHaveLength(1);
    const fn = functions[0]!.Properties!;
    const role = (fn.Role as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0]!;
    expect(role).toMatch(/^Governor/);
    const target = JSON.stringify(fn.Environment);
    expect(target).toContain(`alarm:BrixShare-${stage.name}-CreateRateHigh`);
    expect(target).toContain(JSON.stringify(topic));
    const publishers = resourcesOf(mainT, 'AWS::IAM::Policy').filter((p) =>
      JSON.stringify(p.Properties).includes('sns:Publish'),
    );
    expect(publishers).toHaveLength(1);
    expect(publishers[0]!.Properties).toMatchObject({
      Roles: [{ Ref: role }],
      PolicyDocument: {
        Statement: expect.arrayContaining([
          { Action: 'sns:Publish', Effect: 'Allow', Resource: topic },
          {
            Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
            Effect: 'Allow',
            Resource: ref('kms-key-arn'),
            Condition: { StringEquals: { 'kms:ViaService': `sns.${stage.region}.amazonaws.com` } },
          },
        ]),
      },
    });
  });

  it('SSM: circuit breaker and difficulty defaults, no secret parameter in the template', () => {
    mainT.hasResourceProperties('AWS::SSM::Parameter', {
      Name: `/brix-share/${stage.name}/createEnabled`,
      Value: 'true',
    });
    mainT.hasResourceProperties('AWS::SSM::Parameter', {
      Name: `/brix-share/${stage.name}/powDifficulty`,
      Value: '18',
    });
    expect(json).not.toContain('SecureString');
    for (const p of resourcesOf(mainT, 'AWS::SSM::Parameter')) {
      expect(p.Properties!.Name).not.toMatch(/HmacKey/i);
    }
  });

  it('DNS: alias records for the domain only with the custom domain', () => {
    if (!stage.customDomain) {
      expect(resourcesOf(mainT, 'AWS::Route53::RecordSet')).toHaveLength(0);
      return;
    }
    mainT.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: `${stage.domainName}.`,
      Type: 'A',
    });
    mainT.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: `${stage.domainName}.`,
      Type: 'AAAA',
    });
  });

  it('site URL output: the CloudFront domain, or the custom domain once enabled', () => {
    const out = JSON.stringify(mainT.toJSON().Outputs);
    if (stage.customDomain) expect(out).toContain(`https://${stage.domainName}`);
    else expect(out).toMatch(/"SiteUrl".*DomainName/);
  });

  it('edge: certificate for the domain and a CloudFront WAF with the planned rate limits', () => {
    expect(b.edge.region).toBe('us-east-1');
    if (stage.customDomain) {
      edgeT.hasResourceProperties('AWS::CertificateManager::Certificate', {
        DomainName: stage.domainName,
        ValidationMethod: 'DNS',
      });
    } else {
      expect(resourcesOf(edgeT, 'AWS::CertificateManager::Certificate')).toHaveLength(0);
    }
    const acl = resourcesOf(edgeT, 'AWS::WAFv2::WebACL')[0]!;
    const props = acl.Properties as {
      Scope: string;
      VisibilityConfig: { SampledRequestsEnabled: boolean };
      Rules: {
        Name: string;
        VisibilityConfig: { SampledRequestsEnabled: boolean };
        Statement: { RateBasedStatement?: { Limit: number; EvaluationWindowSec: number } };
      }[];
    };
    expect(props.Scope).toBe('CLOUDFRONT');
    expect(props.VisibilityConfig.SampledRequestsEnabled).toBe(false);
    const limits = Object.fromEntries(
      props.Rules.filter((r) => r.Statement.RateBasedStatement).map((r) => [
        r.Name,
        r.Statement.RateBasedStatement!.Limit,
      ]),
    );
    expect(limits).toEqual({
      RateCreate: RATE_LIMITS.create,
      RateConsume: RATE_LIMITS.consume,
      RateChallenge: RATE_LIMITS.challenge,
      RateGlobal: RATE_LIMITS.global,
    });
    for (const r of props.Rules) expect(r.VisibilityConfig.SampledRequestsEnabled).toBe(false);
    expect(JSON.stringify(props)).toContain('SizeRestrictions_BODY');
    expect(props.Rules.map((r) => r.Name)).toContain('BodyOverCap');
  });

  it('tags every stack with app=brix-share', () => {
    expect(JSON.stringify(mainT.toJSON())).toContain('brix-share');
    for (const s of [b.main, b.edge, b.zoneStack]) {
      if (s) expect(s.tags.tagValues()).toMatchObject({ app: 'brix-share', stage: stage.name });
    }
  });
});

describe('stage wiring', () => {
  it('only prod is configured; its zone stack exists in both modes so the delegation can happen first', () => {
    expect([...new Set(built.map((b) => b.stage.name))]).toEqual(['prod']);
    for (const b of built) {
      expect(b.zoneStack).toBeDefined();
      b.zoneT!.hasResourceProperties('AWS::Route53::HostedZone', {
        Name: `${b.stage.domainName}.`,
      });
      expect(b.main.dependencies).toContain(b.edge);
      // The certificate validates against the zone, so the edge stack depends on it only with the domain.
      expect(b.edge.dependencies.includes(b.zoneStack!)).toBe(b.stage.customDomain);
    }
  });

  it('main stack reads the web ACL (and the certificate when used) from the us-east-1 edge stack', () => {
    for (const b of built) {
      const dist = JSON.stringify(b.mainT.toJSON());
      expect(dist).toContain('"Fn::GetStackOutput"');
      expect(dist).toContain(`"StackName":"BrixShare-${b.stage.name}-edge"`);
      expect(dist.includes('Certificate')).toBe(b.stage.customDomain);
    }
  });
});

describe('sweeper schedule', () => {
  it('runs every 5 minutes with a timeout well under it', () => {
    const b = built[0]!;
    b.mainT.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(5 minutes)' });
    const sweeper = resourcesOf(b.mainT, 'AWS::Lambda::Function').find(
      (f) => f.Properties!.Timeout === 120,
    );
    expect(sweeper).toBeDefined();
  });
});
