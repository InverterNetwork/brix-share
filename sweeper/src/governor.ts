import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { followUpPublishInput } from '@inverternetwork/platform-cdk/follow-up';
import { GetParametersCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DEFAULT_POW_DIFFICULTY, MAX_POW_DIFFICULTY, MIN_POW_DIFFICULTY } from '@brix-share/shared';
import { decide, parseState, SUSTAINED_SEC, type AlarmState } from './governor-policy.ts';
import { logEvent } from './log.ts';

const sns = new SNSClient({ maxAttempts: 1 });
const ssm = new SSMClient({});

interface GovernorEvent {
  source?: string;
  'detail-type'?: string;
  detail?: { state?: { value?: string } };
}

function alarmFromEvent(event: GovernorEvent): AlarmState | undefined {
  if (event['detail-type'] !== 'CloudWatch Alarm State Change') return undefined;
  return event.detail?.state?.value === 'ALARM' ? 'ALARM' : 'OK';
}

export async function handler(
  event: GovernorEvent,
  context: { getRemainingTimeInMillis(): number },
): Promise<void> {
  const prefix = process.env.PARAM_PREFIX;
  if (!prefix) throw new Error('PARAM_PREFIX not set');
  const names = {
    difficulty: `${prefix}/powDifficulty`,
    enabled: `${prefix}/createEnabled`,
    state: `${prefix}/governor`,
  };
  const now = Math.floor(Date.now() / 1000);

  const res = await ssm.send(new GetParametersCommand({ Names: Object.values(names) }));
  const get = (n: string) => res.Parameters?.find((p) => p.Name === n)?.Value;
  const parsedDifficulty = Number(get(names.difficulty));
  const difficulty =
    Number.isInteger(parsedDifficulty) &&
    parsedDifficulty >= MIN_POW_DIFFICULTY &&
    parsedDifficulty <= MAX_POW_DIFFICULTY
      ? parsedDifficulty
      : DEFAULT_POW_DIFFICULTY;
  const createEnabled = get(names.enabled) !== 'false';
  const state = parseState(get(names.state), now);

  const out = decide({ now, state, difficulty, createEnabled, alarmEvent: alarmFromEvent(event) });

  if (out.difficulty !== difficulty) {
    await ssm.send(
      new PutParameterCommand({
        Name: names.difficulty,
        Value: String(out.difficulty),
        Overwrite: true,
      }),
    );
  }
  if (out.createEnabled !== createEnabled) {
    await ssm.send(
      new PutParameterCommand({
        Name: names.enabled,
        Value: String(out.createEnabled),
        Overwrite: true,
      }),
    );
  }
  if (JSON.stringify(out.state) !== JSON.stringify(state)) {
    await ssm.send(
      new PutParameterCommand({
        Name: names.state,
        Value: JSON.stringify(out.state),
        Overwrite: true,
      }),
    );
  }
  logEvent({
    event: 'governor',
    alarm: out.state.alarm,
    difficulty: out.difficulty,
    createEnabled: out.createEnabled,
    actions: out.actions.join(','),
  });

  const target = process.env.CREATE_RATE_TARGET;
  const disabled = createEnabled && !out.createEnabled;
  if (!target || (!disabled && out.difficulty <= difficulty)) return;
  // Alert delivery must leave enough time for the completed control changes to be acknowledged.
  if (context.getRemainingTimeInMillis() < 3000) return;
  try {
    const at = Date.now();
    const update = disabled
      ? {
          updateKey: 'breaker',
          title: 'Share creation disabled',
          text: 'The Governor disabled new shares after sustained high traffic at maximum difficulty. Existing shares remain accessible. Investigate before manually re-enabling creation.',
        }
      : difficultyUpdate(out.difficulty, out.createEnabled);
    const input = followUpPublishInput(target, { ...update, at, revision: at });
    await sns.send(new PublishCommand(input), { abortSignal: AbortSignal.timeout(1500) });
  } catch {
    logEvent({ event: 'governor-follow-up-failed' });
  }
}

function difficultyUpdate(bits: number, enabled: boolean) {
  const max = bits === MAX_POW_DIFFICULTY;
  const effort = 2 ** (bits - DEFAULT_POW_DIFFICULTY);
  const warning =
    max && enabled
      ? ` If the alarm persists for ${SUSTAINED_SEC / 60} minutes at maximum difficulty, the Governor can disable new shares.`
      : '';
  return {
    updateKey: 'difficulty',
    title: 'Automatic abuse protection',
    text: `The Governor raised proof-of-work difficulty to ${bits}${max ? ' (maximum)' : ''}. Default: ${DEFAULT_POW_DIFFICULTY}. Expected work per share: ${effort}× the default.${warning}`,
  };
}
