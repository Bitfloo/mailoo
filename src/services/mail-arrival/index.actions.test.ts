import { mcpLog } from '../../logging.js';
import audit from '../../safety/audit.js';
import type { ImapStub, SdkReply } from '../../test-support/mail-arrival-harness.js';
import {
  arrivalEmail,
  createArrival,
  mockImap,
  sdkAnswers,
  systemOneConfig,
  systemOneMock,
} from '../../test-support/mail-arrival-harness.js';
import { ImapWriteRefused } from '../imap-writes.js';

vi.mock(
  '@typesafe-ai/sdk',
  async () => (await import('../../test-support/mail-arrival-harness.js')).typesafeSdkStub,
);

vi.mock('../../logging.js', () => ({
  mcpLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../safety/audit.js', () => ({
  default: { log: vi.fn().mockResolvedValue(undefined), AUDIT_LOG_PATH: '/tmp/mailoo-audit.log' },
}));

/** The default reply with some answers replaced. */
function answersWith(overrides: SdkReply['answers']): SdkReply {
  const reply = sdkAnswers();
  Object.assign(reply.answers, overrides);
  return reply;
}

// Below importanceFlagMin (3) and isCriticalMin (0.85) with the default answers.
const UNIMPORTANT = { importance: { type: 'score', score: 1, confidence: 0.8 } } as const;
// Below folderFitMin (0.85).
const NO_FOLDER_FIT = { folder_fit_receipts: { type: 'noul', noul: 0.5 } } as const;

/** The IMAP writes in the order they were made. */
function recordWrites(imap: ImapStub): unknown[][] {
  const writes: unknown[][] = [];
  imap.setFlags.mockImplementation(async (...args: unknown[]) => {
    writes.push(['setFlags', ...args]);
  });
  imap.moveEmail.mockImplementation(async (...args: unknown[]) => {
    writes.push(['moveEmail', ...args]);
  });
  return writes;
}

describe('MailArrival.handle actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    systemOneMock.mockResolvedValue(sdkAnswers());
  });

  it('should flag a message before moving it', async () => {
    const imap = mockImap();
    const writes = recordWrites(imap);
    await (await createArrival(imap)).handle({ ...arrivalEmail('10'), uidValidity: '71' });
    expect(writes).toEqual([
      ['setFlags', 'personal', '10', 'INBOX', 'flag', '71'],
      ['moveEmail', 'personal', '10', 'INBOX', 'Receipts', '71'],
    ]);
  });

  it('should move a message without flagging it when the verdict only moves it', async () => {
    systemOneMock.mockResolvedValue(answersWith(UNIMPORTANT));
    const imap = mockImap();
    const writes = recordWrites(imap);
    await (await createArrival(imap)).handle(arrivalEmail('10'));
    expect(writes).toEqual([['moveEmail', 'personal', '10', 'INBOX', 'Receipts', undefined]]);
  });

  it('should flag a message without moving it when the verdict only flags it', async () => {
    systemOneMock.mockResolvedValue(answersWith(NO_FOLDER_FIT));
    const imap = mockImap();
    const writes = recordWrites(imap);
    await (await createArrival(imap)).handle(arrivalEmail('10'));
    expect(writes).toEqual([['setFlags', 'personal', '10', 'INBOX', 'flag', undefined]]);
  });

  it('should write no audit record when the verdict leaves the message alone', async () => {
    systemOneMock.mockResolvedValue(answersWith({ ...UNIMPORTANT, ...NO_FOLDER_FIT }));
    await (await createArrival(mockImap())).handle(arrivalEmail('10'));
    expect(vi.mocked(audit.log).mock.calls).toEqual([]);
  });

  it('should still resolve with the filing when the audit log rejects', async () => {
    vi.mocked(audit.log).mockRejectedValueOnce(new Error('EACCES'));
    const arrival = await createArrival(mockImap());
    await expect(arrival.handle(arrivalEmail('10'))).resolves.toEqual({
      kind: 'apply',
      destinationMailbox: 'Receipts',
      flag: true,
    });
  });

  it.each([
    ['ok', 'ok', 'ok'],
    ['unknown', 'ok', 'error'],
    ['ok', 'unknown', 'error'],
    ['unknown', 'unknown', 'error'],
  ])('should audit flag=%s and move=%s as %s', async (flag, move, result) => {
    const imap = mockImap();
    if (flag === 'unknown') imap.setFlags.mockRejectedValue(new Error('STORE disconnected'));
    if (move === 'unknown') imap.moveEmail.mockRejectedValue(new Error('MOVE disconnected'));
    await (await createArrival(imap)).handle({ ...arrivalEmail('10'), uidValidity: '71' });
    expect(vi.mocked(audit.log).mock.calls).toEqual([
      [
        'mail_arrival',
        'personal',
        {
          uid: '10',
          mailbox: 'INBOX',
          uidValidity: '71',
          destination: 'Receipts',
          flag: true,
          steps: { flag, move },
        },
        result,
      ],
    ]);
  });

  it.each([
    ['ok', 'unknown'],
    ['unknown', 'ok'],
    ['unknown', 'unknown'],
  ])(
    'should retain flag=%s and move=%s on repeat without replaying either write',
    async (flag, move) => {
      const imap = mockImap();
      if (flag === 'unknown') imap.setFlags.mockRejectedValueOnce(new Error('STORE disconnected'));
      if (move === 'unknown') {
        imap.moveEmail.mockRejectedValueOnce(new Error('socket closed after COPY'));
      }
      const arrival = await createArrival(imap);
      const first = await arrival.handle(arrivalEmail('10'));
      const repeat = await arrival.handle(arrivalEmail('10'));
      const failure = { kind: 'incomplete', steps: { flag, move } };
      expect({
        first,
        repeat,
        flags: imap.setFlags.mock.calls.length,
        moves: imap.moveEmail.mock.calls.length,
        classifications: systemOneMock.mock.calls.length,
      }).toEqual({ first: failure, repeat: failure, flags: 1, moves: 1, classifications: 1 });
    },
  );

  it('should distinguish an explicitly blocked move from a lost reply', async () => {
    const imap = mockImap();
    systemOneMock.mockResolvedValue(answersWith(UNIMPORTANT));
    imap.moveEmail.mockRejectedValueOnce(new ImapWriteRefused('stale mailbox'));
    const result = await (await createArrival(imap)).handle(arrivalEmail('10'));
    expect({ result, audit: vi.mocked(audit.log).mock.calls[0]?.[3] }).toEqual({
      result: { kind: 'incomplete', steps: { flag: 'skipped', move: 'refused' } },
      audit: 'error',
    });
  });
});

// injection_high is 0.75 and is_critical_min 0.85 in the default config.
describe('MailArrival.handle thresholds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should stop at the injection filter when contains_prompt_injection reaches injection_high', async () => {
    systemOneMock.mockResolvedValue(
      answersWith({ contains_prompt_injection: { type: 'noul', noul: 0.75 } }),
    );
    const arrival = await createArrival(mockImap());
    expect(await arrival.handle(arrivalEmail('10'))).toEqual({
      kind: 'noop',
      reason: 'injection_filter',
    });
  });

  it('should file a message when contains_prompt_injection is just below injection_high', async () => {
    systemOneMock.mockResolvedValue(
      answersWith({ contains_prompt_injection: { type: 'noul', noul: 0.74 } }),
    );
    const arrival = await createArrival(mockImap());
    expect(await arrival.handle(arrivalEmail('10'))).toEqual({
      kind: 'apply',
      destinationMailbox: 'Receipts',
      flag: true,
    });
  });

  it('should flag an unimportant message when is_critical reaches is_critical_min', async () => {
    systemOneMock.mockResolvedValue(
      answersWith({ ...UNIMPORTANT, is_critical: { type: 'noul', noul: 0.85 } }),
    );
    const arrival = await createArrival(mockImap());
    expect(await arrival.handle(arrivalEmail('10'))).toEqual({
      kind: 'apply',
      destinationMailbox: 'Receipts',
      flag: true,
    });
  });

  it('should not flag an unimportant message when is_critical is just below is_critical_min', async () => {
    systemOneMock.mockResolvedValue(
      answersWith({ ...UNIMPORTANT, is_critical: { type: 'noul', noul: 0.84 } }),
    );
    const arrival = await createArrival(mockImap());
    expect(await arrival.handle(arrivalEmail('10'))).toEqual({
      kind: 'apply',
      destinationMailbox: 'Receipts',
      flag: false,
    });
  });
});

/** An unexpected reward alone weighs 0.25 in the spam score; no other spam signal is set. */
function rewardOnlyAnswers(): SdkReply {
  return answersWith({ offers_unexpected_reward: { type: 'noul', noul: 1 } });
}

function spamWarnings(): unknown[] {
  return vi
    .mocked(mcpLog)
    .mock.calls.filter(([, , message]) => String(message).startsWith('spam_high'))
    .map(([, , message]) => message);
}

describe('MailArrival.handle spam warning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    systemOneMock.mockResolvedValue(rewardOnlyAnswers());
  });

  it('should warn about a message when its spam score reaches spam_high', async () => {
    const thresholds = { ...systemOneConfig().thresholds, spamHigh: 0.25 };
    await (await createArrival(mockImap(), { thresholds })).handle(arrivalEmail('10'));
    expect(spamWarnings()).toEqual(['spam_high account=personal uid=10 mailbox=INBOX']);
  });

  it('should not warn about a message when its spam score is just below spam_high', async () => {
    const thresholds = { ...systemOneConfig().thresholds, spamHigh: 0.26 };
    await (await createArrival(mockImap(), { thresholds })).handle(arrivalEmail('10'));
    expect(spamWarnings()).toEqual([]);
  });
});
