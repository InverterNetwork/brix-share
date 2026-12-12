import { SNSClient } from '@aws-sdk/client-sns';
import { SSMClient } from '@aws-sdk/client-ssm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handler } from '../src/governor.ts';

const target = {
  v: 1,
  topicArn: 'arn:aws:sns:eu-central-1:123456789012:warning',
  incidentKey: 'arn:aws:cloudwatch:eu-central-1:123456789012:alarm:BrixShare-dev-CreateRateHigh',
  labels: { project: 'brix/share', env: 'dev', severity: 'warning' },
  source: 'Governor',
};
const context = { getRemainingTimeInMillis: () => 30000 };
const event = (value: string) => ({
  'detail-type': 'CloudWatch Alarm State Change',
  detail: { state: { value } },
});
const publish = vi.fn().mockResolvedValue({});
const ssm = vi.fn();

function parameters(difficulty: number, lastChange = 0, enabled = true) {
  const values = {
    powDifficulty: String(difficulty),
    createEnabled: String(enabled),
    governor: JSON.stringify({ alarm: 'ALARM', since: 1, lastChange }),
  };
  ssm.mockResolvedValueOnce({
    Parameters: Object.entries(values).map(([name, Value]) => ({ Name: '/dev/' + name, Value })),
  });
}

beforeEach(() => {
  vi.stubEnv('PARAM_PREFIX', '/dev');
  vi.stubEnv('CREATE_RATE_TARGET', JSON.stringify(target));
  vi.spyOn(SSMClient.prototype, 'send').mockImplementation(ssm);
  vi.spyOn(SNSClient.prototype, 'send').mockImplementation(publish);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function reply(index: number) {
  const { input } = publish.mock.calls[index]![0] as {
    input: { TopicArn: string; Message: string };
  };
  expect(input.TopicArn).toBe(target.topicArn);
  const body = JSON.parse(input.Message) as Record<string, unknown>;
  expect(body).toMatchObject({
    type: 'follow-up',
    incidentKey: target.incidentKey,
    labels: target.labels,
    source: 'Governor',
    revision: Date.parse(String(body.at)),
  });
  expect(body).not.toHaveProperty('state');
  return body;
}

function expectWrites(start: number, name: string, value: string) {
  expect(ssm.mock.calls[start]![0]).toMatchObject({
    input: { Name: '/dev/' + name, Value: value, Overwrite: true },
  });
  const state = ssm.mock.calls[start + 1]![0] as { input: { Value: string } };
  expect(state.input).toMatchObject({ Name: '/dev/governor', Overwrite: true });
  expect(JSON.parse(state.input.Value)).toEqual({
    alarm: 'ALARM',
    since: 1,
    lastChange: expect.any(Number),
  });
}

it('edits one self-contained difficulty reply and posts a separate breaker update', async () => {
  parameters(18);
  await handler(event('ALARM'), context);
  expectWrites(1, 'powDifficulty', '20');
  expect(ssm.mock.invocationCallOrder[2]).toBeLessThan(publish.mock.invocationCallOrder[0]!);
  expect(reply(0)).toMatchObject({ updateKey: 'difficulty', text: expect.stringContaining('4×') });
  parameters(22);
  await handler({}, context);
  expectWrites(4, 'powDifficulty', '24');
  expect(reply(1)).toMatchObject({
    updateKey: 'difficulty',
    text: expect.stringMatching(/24 .*maximum.*18.*64×.*60 minutes/),
  });
  parameters(24);
  await handler({}, context);
  expectWrites(7, 'createEnabled', 'false');
  expect(ssm.mock.invocationCallOrder[8]).toBeLessThan(publish.mock.invocationCallOrder[2]!);
  expect(reply(2)).toMatchObject({
    updateKey: 'breaker',
    text: expect.stringContaining('manually re-enabling'),
  });
  expect(publish).toHaveBeenCalledTimes(3);
});

it('stays silent on unchanged ticks, recovery and decay', async () => {
  parameters(20, Math.floor(Date.now() / 1000));
  await handler({}, context);
  parameters(24, 0, false);
  await handler({}, context);
  parameters(24);
  await handler(event('OK'), context);
  ssm.mockResolvedValueOnce({
    Parameters: [
      { Name: '/dev/powDifficulty', Value: '22' },
      { Name: '/dev/governor', Value: JSON.stringify({ alarm: 'OK', since: 1, lastChange: 1 }) },
    ],
  });
  await handler({}, context);
  expect(publish).not.toHaveBeenCalled();
});

it('propagates a failed bookkeeping write without posting a reply', async () => {
  parameters(24);
  ssm.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('SSM write failed'));
  await expect(handler({}, context)).rejects.toThrow('SSM write failed');
  expect(publish).not.toHaveBeenCalled();
});

it('keeps notification failures separate from completed control changes', async () => {
  parameters(24);
  publish.mockRejectedValueOnce(new Error('SNS unavailable'));
  await expect(handler({}, context)).resolves.toBeUndefined();
  expect(publish).toHaveBeenCalledWith(expect.anything(), { abortSignal: expect.any(AbortSignal) });
  parameters(18);
  await handler({}, { getRemainingTimeInMillis: () => 1000 });
  for (const value of [undefined, 'invalid']) {
    vi.stubEnv('CREATE_RATE_TARGET', value);
    parameters(18);
    await expect(handler({}, context)).resolves.toBeUndefined();
  }
  expect(publish).toHaveBeenCalledTimes(1);
});
