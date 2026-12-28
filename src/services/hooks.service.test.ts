import { mcpLog } from '../logging.js';
import type { MockImap } from '../test-support/hooks-harness.js';
import {
  flushHooks,
  hooksConfig,
  meta,
  mockImap,
  recorder,
} from '../test-support/hooks-harness.js';
import type { HookRule } from '../types/index.js';
import eventBus from './event-bus.js';
import HooksService from './hooks.service.js';
import type ImapService from './imap.service.js';
import type { MailArrival } from './mail-arrival/index.js';
import NotifierService from './notifier.service.js';

vi.mock('../logging.js', () => ({
  mcpLog: vi.fn().mockResolvedValue(undefined),
}));

describe('HooksService IMAP apply', () => {
  let hooks: HooksService | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    hooks?.stop();
    hooks = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([{ accounts: [] }, { accounts: ['work'] }])(
    'should limit automatic actions to $accounts',
    async ({ accounts }) => {
      const imap = mockImap();
      const seen: string[] = [];
      const alert = vi.spyOn(NotifierService.prototype, 'alert').mockResolvedValue(undefined);
      hooks = new HooksService(
        hooksConfig({
          accounts,
          rules: [
            { name: 'Invoices', match: { subject: 'Invoice' }, actions: { moveTo: 'Receipts' } },
          ],
        }),
        imap as unknown as ImapService,
        recorder(seen),
      );
      hooks.start({} as never, {});
      for (const account of ['personal', 'work']) {
        eventBus.emit('email:new', {
          account,
          mailbox: 'INBOX',
          emails: [meta({ subject: 'Invoice' }), meta({ id: account })],
        });
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect({
        classified: seen,
        moved: imap.moveEmail.mock.calls.map(([account]) => account),
        alerted: alert.mock.calls.map(([payload]) => payload.account),
      }).toEqual({ classified: accounts, moved: accounts, alerted: [...accounts, ...accounts] });
    },
  );

  it('should not send excluded accounts to sampling', async () => {
    const createMessage = vi.fn();
    hooks = new HooksService(
      hooksConfig({ onNewEmail: 'triage', accounts: [] }),
      mockImap() as unknown as ImapService,
    );
    hooks.start({ createMessage } as never, { sampling: true });
    await flushHooks([meta()]);
    expect(createMessage.mock.calls).toEqual([]);
  });

  it('should guard both static flag changes with the watched UIDVALIDITY', async () => {
    const imap = mockImap();
    hooks = new HooksService(
      hooksConfig({
        rules: [
          {
            name: 'flag-read',
            match: { from: 'alice@example.com' },
            actions: { flag: true, markRead: true },
          },
        ],
      }),
      imap as unknown as ImapService,
    );
    hooks.start({} as never, { sampling: false });

    await flushHooks([meta()]);

    expect(imap.setFlags.mock.calls).toEqual([
      ['personal', '10', 'INBOX', 'flag', '7'],
      ['personal', '10', 'INBOX', 'read', '7'],
    ]);
  });

  it('should guard the flag and subsequent move with the watched UIDVALIDITY', async () => {
    const imap = mockImap();
    hooks = new HooksService(
      hooksConfig({
        rules: [
          {
            name: 'receipts-vendor',
            match: { from: 'billing@example.com' },
            actions: { flag: true, moveTo: 'Receipts' },
          },
        ],
      }),
      imap as unknown as ImapService,
    );
    hooks.start({} as never, { sampling: false });

    await flushHooks([meta({ from: { address: 'billing@example.com' } })]);

    expect(imap.setFlags).toHaveBeenCalledWith('personal', '10', 'INBOX', 'flag', '7');
    expect(imap.moveEmail).toHaveBeenCalledWith('personal', '10', 'INBOX', 'Receipts', '7');
    expect(imap.setFlags.mock.invocationCallOrder[0]).toBeLessThan(
      imap.moveEmail.mock.invocationCallOrder[0],
    );
  });

  it('should guard sampled flag changes with the watched UIDVALIDITY', async () => {
    const imap = mockImap();
    const createMessage = vi.fn().mockResolvedValue({
      model: 'fast',
      content: { type: 'text', text: JSON.stringify([{ flag: true, labels: [] }]) },
    });
    hooks = new HooksService(
      hooksConfig({ onNewEmail: 'triage', autoFlag: true }),
      imap as unknown as ImapService,
    );
    hooks.start({ createMessage } as never, {
      sampling: true,
    });

    await flushHooks([meta()]);

    expect(imap.setFlags.mock.calls).toEqual([['personal', '10', 'INBOX', 'flag', '7']]);
  });

  it('XORs MailArrival.handle against triageBatch createMessage', async () => {
    const imap = mockImap();
    const createMessage = vi.fn();
    const handle = vi.fn().mockResolvedValue({ kind: 'noop', reason: 'no_folder_fit' });
    hooks = new HooksService(
      hooksConfig({ onNewEmail: 'triage' }),
      imap as unknown as ImapService,
      { mailArrival: { handle } as unknown as MailArrival },
    );
    hooks.start({ createMessage } as never, {
      sampling: true,
    });

    await flushHooks([meta()]);

    expect(handle).toHaveBeenCalledOnce();
    expect(createMessage).not.toHaveBeenCalled();
  });
});

describe('HooksService static rule actions', () => {
  let hooks: HooksService | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    hooks?.stop();
    hooks = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const fromAlice = { from: 'alice@example.com' };

  async function applyRules(rules: HookRule[], imap: MockImap = mockImap()): Promise<MockImap> {
    hooks = new HooksService(hooksConfig({ rules }), imap as unknown as ImapService);
    hooks.start({} as never, { sampling: false });
    await flushHooks([meta()]);
    return imap;
  }

  it('should not flag an email when the matching rule has no flag action', async () => {
    const imap = await applyRules([
      { name: 'known', match: fromAlice, actions: { labels: ['A'] } },
    ]);
    expect(imap.setFlags.mock.calls).toEqual([]);
  });

  it('should apply the first matching rule when two rules match', async () => {
    const imap = await applyRules([
      { name: 'first', match: fromAlice, actions: { labels: ['First'] } },
      { name: 'second', match: { from: '*@example.com' }, actions: { labels: ['Second'] } },
    ]);
    expect(imap.addLabel.mock.calls).toEqual([['personal', '10', 'INBOX', 'First', '7']]);
  });

  it('should apply every label of a rule', async () => {
    const imap = await applyRules([
      { name: 'tags', match: fromAlice, actions: { labels: ['Board', 'Q4'] } },
    ]);
    expect(imap.addLabel.mock.calls).toEqual([
      ['personal', '10', 'INBOX', 'Board', '7'],
      ['personal', '10', 'INBOX', 'Q4', '7'],
    ]);
  });

  it.each<['addLabel' | 'setFlags' | 'moveEmail', HookRule['actions'], string]>([
    ['addLabel', { labels: ['Board'] }, 'Could not add label "Board" to email 10'],
    ['setFlags', { flag: true }, 'Could not flag email 10'],
    ['setFlags', { markRead: true }, 'Could not mark email 10 as read'],
    ['moveEmail', { moveTo: 'Receipts' }, 'Could not move email 10 to Receipts'],
  ])('should log a warning when %s fails for %j', async (method, actions, message) => {
    const imap = mockImap();
    imap[method].mockRejectedValue(new Error('NO [CANNOT] refused'));
    await applyRules([{ name: 'r', match: fromAlice, actions }], imap);
    const failures = vi
      .mocked(mcpLog)
      .mock.calls.filter(([, , text]) => String(text).startsWith('Could not'));
    expect(failures).toEqual([['warning', 'hooks', message]]);
  });

  it('should still move the email when setting the flag fails', async () => {
    const imap = mockImap();
    imap.setFlags.mockRejectedValue(new Error('NO [CANNOT] refused'));
    await applyRules(
      [{ name: 'r', match: fromAlice, actions: { flag: true, moveTo: 'Done' } }],
      imap,
    );
    expect(imap.moveEmail.mock.calls).toEqual([['personal', '10', 'INBOX', 'Done', '7']]);
  });
});

describe('HooksService static rule alerts', () => {
  let hooks: HooksService | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    hooks?.stop();
    hooks = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function alertFor(rule: HookRule) {
    const alert = vi.spyOn(NotifierService.prototype, 'alert').mockResolvedValue(undefined);
    hooks = new HooksService(hooksConfig({ rules: [rule] }), mockImap() as unknown as ImapService);
    hooks.start({} as never, { sampling: false });
    await flushHooks([meta()]);
    return alert.mock.calls[0];
  }

  it('should alert a flag rule at high priority with its labels and rule name', async () => {
    const [payload] =
      (await alertFor({
        name: 'board',
        match: { from: 'alice@example.com' },
        actions: { flag: true, labels: ['Board'] },
      })) ?? [];
    expect(payload).toMatchObject({
      uid: '10',
      priority: 'high',
      labels: ['Board'],
      ruleName: 'board',
    });
  });

  it('should alert a rule without flag at normal priority', async () => {
    const [payload] =
      (await alertFor({
        name: 'known',
        match: { from: 'alice@example.com' },
        actions: { labels: ['Known'] },
      })) ?? [];
    expect(payload?.priority).toBe('normal');
  });

  it.each([
    [true, true],
    [undefined, false],
  ] as const)('with alert %s, should force the notification: %s', async (alert, forced) => {
    const call = await alertFor({
      name: 'board',
      match: { from: 'alice@example.com' },
      actions: { alert },
    });
    expect(call?.[1]).toBe(forced);
  });
});
