import {
  createMockConnectionManager,
  createMockImapClient,
  fetchUidRows,
  gmailMailboxes,
} from '../test-support/imap-client-fake.js';
import ImapService from './imap.service.js';
import { ImapWriteRefused } from './imap-writes.js';
import { MAILBOX_LOCK_TIMEOUT_MS } from './mailbox-lock.js';

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let connections: ReturnType<typeof createMockConnectionManager>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    client.fetchAll.mockImplementation(fetchUidRows(1, 3, 5, 42, 99));
    connections = createMockConnectionManager(client);
    service = new ImapService(connections);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['move', async () => service.moveEmail('test', '42', 'INBOX', 'Archive')],
    ['trash', async () => service.deleteEmail('test', '42')],
    ['delete', async () => service.deleteEmail('test', '42', 'INBOX', true)],
    ['draft', async () => service.deleteDraft('test', 42, 'Drafts')],
    ['bulkMove', async () => service.bulkMove('test', [3, 5], 'INBOX', 'Archive')],
    ['bulkTrash', async () => service.bulkDelete('test', [3, 5], 'INBOX')],
    ['bulkDelete', async () => service.bulkDelete('test', [3, 5], 'INBOX', true)],
  ])('should reject unsafe %s before a folder-wide expunge', async (_, write) => {
    client.capabilities.clear();
    await expect(write()).rejects.toThrow(/UIDPLUS/);
    expect(client.fetchAll.mock.calls).toEqual([]);
    expect([client.messageMove.mock.calls, client.messageDelete.mock.calls]).toEqual([[], []]);
  });

  it.each<[string, () => Promise<void>]>([
    ['move', async () => service.moveEmail('test', '42', 'Archive', 'Receipts')],
    ['trash', async () => service.deleteEmail('test', '42', 'Archive')],
    ['expunge', async () => service.deleteEmail('test', '42', 'Archive', true)],
    ['draft cleanup', async () => service.deleteDraft('test', 42, 'Archive')],
    ['flag', async () => service.setFlags('test', '42', 'Archive', 'flag')],
    ['unflag', async () => service.setFlags('test', '42', 'Archive', 'unflag')],
  ])('should refuse %s without writing when the requested UID is missing', async (_, write) => {
    // An unsolicited FETCH for sequence 42 can describe a different UID.
    client.fetchAll.mockResolvedValue([{ seq: 42, uid: 43 }]);

    const attempt = write();
    await expect(attempt).rejects.toThrow(ImapWriteRefused);
    await expect(attempt).rejects.toThrow('Email 42 not found in Archive');
    expect([
      ...client.messageMove.mock.calls,
      ...client.messageDelete.mock.calls,
      ...client.messageFlagsAdd.mock.calls,
      ...client.messageFlagsRemove.mock.calls,
    ]).toEqual([]);
    expect(client._releaseFn).toHaveBeenCalledOnce();
  });

  it('should leave the message untouched and release the lock if UID FETCH fails', async () => {
    client.fetchAll.mockRejectedValue(new Error('Command failed: NO [UNAVAILABLE]'));

    await expect(service.deleteEmail('test', '42', 'Archive', true)).rejects.toThrow('UNAVAILABLE');
    expect(client.messageDelete.mock.calls).toEqual([]);
    expect(client._releaseFn).toHaveBeenCalledOnce();
  });

  it('should check the UID under the same lock and never repeat an unconfirmed move', async () => {
    client.messageMove.mockRejectedValue(new Error('Lost response'));

    await expect(service.moveEmail('test', '42', 'Archive', 'Receipts')).rejects.toThrow(
      'Lost response',
    );
    expect(client.fetchAll.mock.calls).toEqual([['42', { uid: true }, { uid: true }]]);
    expect(client.getMailboxLock).toHaveBeenCalledBefore(client.fetchAll);
    expect(client.fetchAll).toHaveBeenCalledBefore(client.messageMove);
    expect(client.messageMove.mock.calls).toEqual([['42', 'Receipts', { uid: true }]]);
    expect(client.messageMove).toHaveBeenCalledBefore(client._releaseFn);
  });

  it('should allow a native MOVE without UIDPLUS but still refuse a permanent delete', async () => {
    client.capabilities = new Map([['MOVE', true]]);
    await service.moveEmail('test', '42', 'INBOX', 'Archive');
    await expect(service.deleteEmail('test', '42', 'INBOX', true)).rejects.toThrow(/UIDPLUS/);
    expect(client.messageMove.mock.calls).toEqual([['42', 'Archive', { uid: true }]]);
  });

  it('should count vanished UIDs and missing COPYUID mappings separately from confirmed moves', async () => {
    client.fetchAll.mockResolvedValue([{ uid: 3 }, { uid: 7 }]);
    client.messageMove.mockResolvedValue({ uidMap: new Map([[3, 92]]) });
    const result = await service.bulkMove('test', [3, 5, 7], 'INBOX', 'Archive');
    expect([result, client.messageMove.mock.calls]).toEqual([
      {
        total: 3,
        succeeded: 1,
        failed: 2,
        errors: [expect.stringMatching(/5/), expect.stringMatching(/7/)],
      },
      [['3,7', 'Archive', { uid: true }]],
    ]);
  });

  it('should not submit a write for an entirely missing UID set', async () => {
    client.fetchAll.mockResolvedValue([]);
    const result = await service.bulkDelete('test', [3, 5], 'INBOX', true);
    expect([result.failed, client.messageDelete.mock.calls]).toEqual([2, []]);
  });

  describe('moveEmail', () => {
    it('moves email between mailboxes', async () => {
      client.list.mockResolvedValue([{ name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox' }]);

      await service.moveEmail('test', '42', 'INBOX', 'Archive');

      expect(client.getMailboxLock).toHaveBeenCalledWith('INBOX', {
        acquireTimeout: MAILBOX_LOCK_TIMEOUT_MS,
      });
      expect(client.messageMove).toHaveBeenCalledWith('42', 'Archive', { uid: true });
      expect(client._releaseFn).toHaveBeenCalledTimes(1);
    });

    it('calls sanitizeMailboxName on inputs', async () => {
      client.list.mockResolvedValue([]);

      // Passing valid names — sanitize should pass them through without error
      await service.moveEmail('test', '1', 'INBOX', 'Sent');

      expect(client.messageMove).toHaveBeenCalledWith('1', 'Sent', { uid: true });
    });

    it('should reject when the server refuses the move', async () => {
      client.messageMove.mockResolvedValue(false);

      await expect(service.moveEmail('test', '42', 'INBOX', 'Archive')).rejects.toThrow(
        'IMAP server rejected the move from "INBOX" to "Archive".',
      );
    });

    it('should refuse to move out of a virtual folder', async () => {
      client.list.mockResolvedValue(gmailMailboxes());

      await expect(service.moveEmail('test', '42', '[Gmail]/All Mail', 'Archive')).rejects.toThrow(
        /is a virtual folder/,
      );
      expect(client.messageMove).not.toHaveBeenCalled();
    });

    // imapflow gives the role to one folder per role and may infer it from a name,
    // so a virtual folder can carry the LIST flag alone or the role alone.
    it.each([
      ['\\All', { name: 'All', path: 'Archive/All', flags: new Set(['\\All']) }],
      [
        '\\Flagged',
        { name: 'Starred', path: 'Starred', specialUse: '\\Flagged', flags: new Set() },
      ],
    ])(
      'should refuse to move out of a folder marked %s in one place only',
      async (role, folder) => {
        client.list.mockResolvedValue([...gmailMailboxes(), folder]);

        await expect(service.moveEmail('test', '42', folder.path, 'Archive')).rejects.toThrow(
          `"${folder.path}" is a virtual folder (${role}).`,
        );
      },
    );
  });

  // -----------------------------------------------------------------------
  // deleteEmail
  // -----------------------------------------------------------------------

  describe('deleteEmail', () => {
    it.each([false, true])(
      'should reject a reused UID after selecting the mailbox (permanent=%s)',
      async (permanent) => {
        Object.assign(client, { mailbox: { path: 'Drafts', uidValidity: 7n } });
        client.getMailboxLock.mockImplementation(async () => {
          Object.assign(client, { mailbox: { path: 'Drafts', uidValidity: 8n } });
          return { release: client._releaseFn };
        });

        await expect(service.deleteEmail('test', '42', 'Drafts', permanent, '7')).rejects.toThrow(
          /UIDVALIDITY/,
        );
        expect([client.messageMove.mock.calls, client.messageDelete.mock.calls]).toEqual([[], []]);
        expect(client._releaseFn).toHaveBeenCalledOnce();
      },
    );

    it('permanently deletes when permanent=true', async () => {
      await service.deleteEmail('test', '99', 'INBOX', true);

      expect(client.messageDelete).toHaveBeenCalledWith('99', { uid: true });
      expect(client.messageMove).not.toHaveBeenCalled();
      expect(client._releaseFn).toHaveBeenCalledTimes(1);
    });

    it('should reject when the server refuses the permanent delete', async () => {
      client.messageDelete.mockResolvedValue(false);

      await expect(service.deleteEmail('test', '99', 'INBOX', true)).rejects.toThrow(
        'IMAP server rejected the delete operation.',
      );
    });

    // The folder names differ from the 'Trash' fallback, so a lookup that
    // ignores the \\Trash role cannot pass.
    it('should move to the Gmail \\Trash folder when permanent=false', async () => {
      client.list.mockResolvedValue(gmailMailboxes());

      await service.deleteEmail('test', '99', 'INBOX', false);

      expect(client.messageMove).toHaveBeenCalledWith('99', '[Gmail]/Trash', { uid: true });
      expect(client.list).toHaveBeenCalledOnce();
      expect(client.messageDelete).not.toHaveBeenCalled();
    });

    it('should move to INBOX.Trash on a server with the INBOX. namespace', async () => {
      client.list.mockResolvedValue([
        { name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', flags: new Set<string>() },
        { name: 'Trash', path: 'INBOX.Trash', specialUse: '\\Trash', flags: new Set<string>() },
      ]);

      await service.deleteEmail('test', '99', 'INBOX', false);

      expect(client.messageMove).toHaveBeenCalledWith('99', 'INBOX.Trash', { uid: true });
    });

    // imapflow gives a folder the \Trash role from its SPECIAL-USE flag or a known
    // name such as "Deleted Items"; a mailbox with neither has no \Trash folder.
    it('should move to Trash when no folder has the \\Trash role', async () => {
      client.list.mockResolvedValue([
        { name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', flags: new Set<string>() },
      ]);

      await service.deleteEmail('test', '99', 'INBOX', false);

      expect(client.messageMove).toHaveBeenCalledWith('99', 'Trash', { uid: true });
    });

    it.each(['[Gmail]/All Mail', '[Gmail]/Starred'])(
      'should refuse to move to Trash from the virtual folder %s',
      async (mailbox) => {
        client.list.mockResolvedValue(gmailMailboxes());

        await expect(service.deleteEmail('test', '99', mailbox, false)).rejects.toThrow(
          /is a virtual folder/,
        );
        expect(client.messageMove).not.toHaveBeenCalled();
      },
    );

    it('should reject when the server refuses the move to Trash', async () => {
      client.list.mockResolvedValue(gmailMailboxes());
      client.messageMove.mockResolvedValue(false);

      await expect(service.deleteEmail('test', '99', 'INBOX', false)).rejects.toThrow(
        'IMAP server rejected the move to Trash.',
      );
    });
  });

  describe('bulkDelete', () => {
    it('should move every id to the \\Trash folder by default', async () => {
      client.list.mockResolvedValue(gmailMailboxes());

      const result = await service.bulkDelete('test', [3, 5], 'INBOX');

      expect(result).toEqual({ total: 2, succeeded: 2, failed: 0 });
      expect(client.messageMove).toHaveBeenCalledWith('3,5', '[Gmail]/Trash', { uid: true });
      expect(client.list).toHaveBeenCalledOnce();
    });

    it('should move every id to Trash when no folder has the \\Trash role', async () => {
      client.list.mockResolvedValue([
        { name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', flags: new Set<string>() },
      ]);

      await service.bulkDelete('test', [3, 5], 'INBOX');

      expect(client.messageMove).toHaveBeenCalledWith('3,5', 'Trash', { uid: true });
    });

    it('should never expunge by default', async () => {
      client.list.mockResolvedValue(gmailMailboxes());

      await service.bulkDelete('test', [3, 5], 'INBOX');

      expect(client.messageDelete).not.toHaveBeenCalled();
    });

    it('should expunge every id when permanent=true', async () => {
      const result = await service.bulkDelete('test', [3, 5], 'INBOX', true);

      expect(result).toEqual({ total: 2, succeeded: 2, failed: 0 });
      expect(client.messageDelete).toHaveBeenCalledWith('3,5', { uid: true });
    });

    it('should refuse to move to Trash from a virtual folder', async () => {
      client.list.mockResolvedValue(gmailMailboxes());

      await expect(service.bulkDelete('test', [3], '[Gmail]/All Mail')).rejects.toThrow(
        /is a virtual folder/,
      );
      expect(client.messageMove).not.toHaveBeenCalled();
    });

    it('should report every id failed when the server refuses the move to Trash', async () => {
      client.list.mockResolvedValue(gmailMailboxes());
      client.messageMove.mockResolvedValue(false);

      const result = await service.bulkDelete('test', [3, 5], 'INBOX');

      expect(result).toEqual({
        total: 2,
        succeeded: 0,
        failed: 2,
        errors: ['IMAP server rejected the move to Trash.'],
      });
    });

    it('should report every id failed when the server refuses the expunge', async () => {
      client.messageDelete.mockResolvedValue(false);

      const result = await service.bulkDelete('test', [3, 5], 'INBOX', true);

      expect(result).toEqual({
        total: 2,
        succeeded: 0,
        failed: 2,
        errors: ['IMAP server rejected the delete operation.'],
      });
    });

    it.each([
      ['an expunge', true, 'messageDelete'],
      ['a move to Trash', false, 'messageMove'],
    ] as const)('should report the server error when %s fails', async (_, permanent, command) => {
      client.list.mockResolvedValue(gmailMailboxes());
      client[command].mockRejectedValue(new Error('Command failed: NO [UNAVAILABLE]'));

      const result = await service.bulkDelete('test', [3, 5], 'INBOX', permanent);

      expect(result).toEqual({
        total: 2,
        succeeded: 0,
        failed: 2,
        errors: ['Command failed: NO [UNAVAILABLE]'],
      });
    });
  });

  describe('bulkMove', () => {
    it('should move every id to the destination in one command', async () => {
      client.list.mockResolvedValue(gmailMailboxes());

      const result = await service.bulkMove('test', [3, 5], 'INBOX', 'Receipts');

      expect(result).toEqual({ total: 2, succeeded: 2, failed: 0 });
      expect(client.messageMove).toHaveBeenCalledWith('3,5', 'Receipts', { uid: true });
    });

    it('should report every id failed when the server refuses the move', async () => {
      client.messageMove.mockResolvedValue(false);

      const result = await service.bulkMove('test', [3, 5], 'INBOX', 'Receipts');

      expect(result).toEqual({
        total: 2,
        succeeded: 0,
        failed: 2,
        errors: ['IMAP server rejected the move operation.'],
      });
    });

    it('should report the server error when the move fails', async () => {
      client.messageMove.mockRejectedValue(new Error("Mailbox doesn't exist: Receipts"));

      const result = await service.bulkMove('test', [3, 5], 'INBOX', 'Receipts');

      expect(result).toEqual({
        total: 2,
        succeeded: 0,
        failed: 2,
        errors: ["Mailbox doesn't exist: Receipts"],
      });
    });

    it('should refuse to move out of a virtual folder', async () => {
      client.list.mockResolvedValue(gmailMailboxes());

      await expect(service.bulkMove('test', [3], '[Gmail]/Starred', 'Receipts')).rejects.toThrow(
        /is a virtual folder/,
      );
      expect(client.messageMove).not.toHaveBeenCalled();
    });

    it('should release the mailbox lock when the move fails', async () => {
      client.messageMove.mockRejectedValue(new Error('connection lost'));

      await service.bulkMove('test', [3], 'INBOX', 'Receipts');

      expect(client._releaseFn).toHaveBeenCalledTimes(1);
    });
  });
});
