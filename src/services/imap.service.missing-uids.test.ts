import {
  createMockConnectionManager,
  createMockImapClient,
  gmailMailboxes,
} from '../test-support/imap-client-fake.js';
import ImapService from './imap.service.js';

// A server answers OK to a STORE, MOVE or EXPUNGE of a UID the mailbox does not hold, so
// imapflow reports success for a message that another client moved or deleted before.
describe('ImapService, a change of a UID the mailbox does not hold', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  /** The UIDs a SEARCH finds, and those it finds once a NOOP brought news of later mail. */
  function mailboxHolds(uids: number[], afterNoop = uids) {
    let held = uids;
    client.noop.mockImplementation(async () => {
      held = afterNoop;
    });
    client.search.mockImplementation(async ({ uid }: { uid: string }) =>
      held.filter((one) => uid.split(',').includes(String(one))),
    );
  }

  /** The changes that reached the server, as command and UID set. */
  function changes() {
    return (
      ['messageMove', 'messageDelete', 'messageFlagsAdd', 'messageFlagsRemove'] as const
    ).flatMap((command) => client[command].mock.calls.map(([range]) => `${command} ${range}`));
  }

  beforeEach(() => {
    client = createMockImapClient();
    client.list.mockResolvedValue(gmailMailboxes());
    service = new ImapService(createMockConnectionManager(client));
  });

  const single: [string, () => Promise<void>, string][] = [
    [
      'moveEmail',
      async () => service.moveEmail('test', '42', 'INBOX', 'Receipts'),
      'messageMove 42',
    ],
    ['deleteEmail to Trash', async () => service.deleteEmail('test', '42'), 'messageMove 42'],
    [
      'deleteEmail for good',
      async () => service.deleteEmail('test', '42', 'INBOX', true),
      'messageDelete 42',
    ],
    ['setFlags', async () => service.setFlags('test', '42', 'INBOX', 'read'), 'messageFlagsAdd 42'],
  ];

  it.each(single)(
    'should be refused as not found by %s, with nothing sent',
    async (_name, call) => {
      mailboxHolds([41, 43]);

      await expect(call()).rejects.toThrow('Email 42 not found in INBOX');
      expect(changes()).toEqual([]);
    },
  );

  // The watcher announces mail from a connection of its own, ahead of this one hearing of it.
  it.each(single)(
    'should go ahead in %s once a NOOP shows the message has arrived',
    async (_name, call, change) => {
      mailboxHolds([41], [41, 42]);

      await call();

      expect(changes()).toEqual([change]);
    },
  );

  it('should leave the decision to the change when the server refuses the SEARCH', async () => {
    client.search.mockResolvedValue(false);

    await service.moveEmail('test', '42', 'INBOX', 'Receipts');

    expect(changes()).toEqual(['messageMove 42']);
  });

  const bulk: [string, (ids: number[]) => ReturnType<ImapService['bulkMove']>, string][] = [
    ['bulkMove', async (ids) => service.bulkMove('test', ids, 'INBOX', 'Receipts'), 'messageMove'],
    ['bulkDelete to Trash', async (ids) => service.bulkDelete('test', ids, 'INBOX'), 'messageMove'],
    [
      'bulkDelete for good',
      async (ids) => service.bulkDelete('test', ids, 'INBOX', true),
      'messageDelete',
    ],
    [
      'bulkSetFlags',
      async (ids) => service.bulkSetFlags('test', ids, 'INBOX', 'mark_unread'),
      'messageFlagsRemove',
    ],
  ];

  it.each(bulk)(
    'should be counted as failed and named by %s, which changes the others',
    async (_name, call, command) => {
      mailboxHolds([3, 5]);

      const result = await call([3, 4, 5, 6]);

      expect({ result, changes: changes() }).toEqual({
        result: { total: 4, succeeded: 2, failed: 2, errors: ['Not found in INBOX: 4, 6'] },
        changes: [`${command} 3,5`],
      });
    },
  );

  it.each(bulk)('should send nothing from %s when it holds none of them', async (_name, call) => {
    mailboxHolds([]);

    const result = await call([4, 6]);

    expect({ result, changes: changes() }).toEqual({
      result: { total: 2, succeeded: 0, failed: 2, errors: ['Not found in INBOX: 4, 6'] },
      changes: [],
    });
  });

  it('should count every id as failed when the server refuses the change of the others', async () => {
    mailboxHolds([3]);
    client.messageMove.mockResolvedValue(false);

    const result = await service.bulkMove('test', [3, 4], 'INBOX', 'Receipts');

    expect(result).toEqual({
      total: 2,
      succeeded: 0,
      failed: 2,
      errors: ['Not found in INBOX: 4', 'IMAP server rejected the move operation.'],
    });
  });
});
