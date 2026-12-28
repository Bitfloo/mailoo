import {
  createMockConnectionManager,
  createMockImapClient,
  fetchUidRows,
  gmailMailboxes,
} from '../test-support/imap-client-fake.js';
import ImapService from './imap.service.js';

// A server answers OK to a STORE, MOVE or EXPUNGE of a UID the mailbox does not hold, so
// imapflow reports success for a message that another client moved or deleted before.
describe('ImapService, a change of a UID the mailbox does not hold', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  function mailboxHolds(uids: number[], afterNoop = uids) {
    Object.assign(client, { mailbox: { uidValidity: 12n, uidNext: Math.max(...uids, 0) + 1 } });
    client.fetchAll.mockImplementation(fetchUidRows(...uids));
    client.noop.mockImplementation(async () => {
      client.fetchAll.mockImplementation(fetchUidRows(...afterNoop));
    });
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

  it('should refuse a reused UID if a refresh discovers a folder reset', async () => {
    mailboxHolds([41]);
    client.noop.mockImplementation(async () => {
      Object.assign(client, { mailbox: { uidValidity: 13n, uidNext: 43 } });
      client.fetchAll.mockImplementation(fetchUidRows(42));
    });
    await expect(service.moveEmail('test', '42', 'INBOX', 'Receipts')).rejects.toThrow(
      /UIDVALIDITY/,
    );
    expect(changes()).toEqual([]);
  });

  it('should avoid a refresh for a permanently missing old UID', async () => {
    mailboxHolds([43]);
    await expect(service.moveEmail('test', '42', 'INBOX', 'Receipts')).rejects.toThrow(/not found/);
    expect(client.noop.mock.calls).toEqual([]);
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
        result: { total: 4, succeeded: 2, failed: 2, errors: ['UIDs missing before write: 4,6'] },
        changes: [`${command} 3,5`],
      });
    },
  );

  it.each(bulk)('should send nothing from %s when it holds none of them', async (_name, call) => {
    mailboxHolds([]);

    const result = await call([4, 6]);

    expect({ result, changes: changes() }).toEqual({
      result: { total: 2, succeeded: 0, failed: 2, errors: ['UIDs missing before write: 4,6'] },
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
      errors: ['UIDs missing before write: 4', 'IMAP server rejected the move operation.'],
    });
  });
});
