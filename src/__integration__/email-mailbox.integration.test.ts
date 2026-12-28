import type { TestServices } from './helpers/index.js';
import {
  buildTestAccount,
  createTestServices,
  seedEmail,
  TEST_ACCOUNT_NAME,
  waitForDelivery,
} from './helpers/index.js';

describe('Mailbox Management Operations', () => {
  let services: TestServices;

  beforeAll(async () => {
    services = createTestServices(buildTestAccount());
  });

  afterAll(async () => {
    await services.connections.closeAll();
  });

  // ---------------------------------------------------------------------------
  // create_mailbox
  // ---------------------------------------------------------------------------

  describe('createMailbox', () => {
    it('should create a new mailbox folder', async () => {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'TestFolder');

      const mailboxes = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
      const created = mailboxes.find((m) => m.path === 'TestFolder');
      expect(created).toBeDefined();

      // Cleanup
      await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'TestFolder');
    });

    it('should create a nested mailbox folder', async () => {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'Parent.Child');

      const mailboxes = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
      const created = mailboxes.find((m) => m.path === 'Parent.Child' || m.path === 'Parent/Child');
      expect(created).toBeDefined();

      // Cleanup
      try {
        await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'Parent.Child');
      } catch {
        await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'Parent/Child');
      }
      // The server created the parent folder too; it outlives its child.
      await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'Parent');
    });
  });

  // ---------------------------------------------------------------------------
  // rename_mailbox
  // ---------------------------------------------------------------------------

  describe('renameMailbox', () => {
    it('should rename a mailbox folder', async () => {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'OldName');

      await services.imapService.renameMailbox(TEST_ACCOUNT_NAME, 'OldName', 'NewName');

      const mailboxes = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
      const oldExists = mailboxes.find((m) => m.path === 'OldName');
      const newExists = mailboxes.find((m) => m.path === 'NewName');

      expect(oldExists).toBeUndefined();
      expect(newExists).toBeDefined();

      // Cleanup
      await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'NewName');
    });
  });

  // ---------------------------------------------------------------------------
  // delete_mailbox
  // ---------------------------------------------------------------------------

  describe('deleteMailbox', () => {
    it('should delete a mailbox folder', async () => {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'ToDelete');

      await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'ToDelete');

      const mailboxes = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
      const deleted = mailboxes.find((m) => m.path === 'ToDelete');
      expect(deleted).toBeUndefined();
    });

    it('should refuse to delete INBOX', async () => {
      await expect(services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'inbox')).rejects.toThrow(
        'INBOX cannot be deleted',
      );
    });

    // GreenMail advertises no SPECIAL-USE; imapflow assigns \Trash from the name,
    // the same path a server without RFC 6154 takes.
    it('should refuse to delete the Trash folder and keep it', async () => {
      const before = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
      const createdHere = !before.some((m) => m.path === 'Trash');
      if (createdHere) {
        await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'Trash');
      }

      try {
        await expect(
          services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'Trash'),
        ).rejects.toThrow(/special-use folder \(\\Trash\)/);
        const after = await services.imapService.listMailboxes(TEST_ACCOUNT_NAME);
        expect(after.map((m) => m.path)).toContain('Trash');
      } finally {
        // Later files share this GreenMail account. deleteMailbox refuses Trash,
        // so the folder made here is removed on the IMAP client directly.
        if (createdHere) {
          const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
          await client.mailboxDelete('Trash');
        }
      }
    });
  });

  describe('findEmailFolder', () => {
    it('should find which folder an email belongs to', async () => {
      await seedEmail({ subject: 'Find folder test' });
      await waitForDelivery('Find folder test');

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Find folder test',
      });
      const emailId = list.items[0].id;

      const result = await services.imapService.findEmailFolder(
        TEST_ACCOUNT_NAME,
        emailId,
        'INBOX',
      );

      expect(result).toBeDefined();
      expect(result.folders).toBeInstanceOf(Array);
      expect(result.folders.length).toBeGreaterThanOrEqual(1);
    });

    // The ID passed in was offered for the folder found, where it names another message.
    it('should return the ID the message has in the other folder when the two IDs differ', async () => {
      const folder = 'UidDiffers';
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, folder);
      await seedEmail({ subject: 'Folder decoy' });
      await waitForDelivery('Folder decoy');
      await seedEmail({ subject: 'Folder target' });
      await waitForDelivery('Folder target');
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Folder target',
      });
      const inboxId = list.items[0].id;
      const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
      const lock = await client.getMailboxLock('INBOX');
      try {
        await client.messageCopy(inboxId, folder, { uid: true });
      } finally {
        lock.release();
      }

      const { folders } = await services.imapService.findEmailFolder(
        TEST_ACCOUNT_NAME,
        inboxId,
        'INBOX',
      );

      const found = folders.find(({ path }) => path === folder);
      const [folderId = ''] = found?.emailIds ?? [];
      const email = await services.imapService.getEmail(TEST_ACCOUNT_NAME, folderId, folder);
      expect({ sameId: folderId === inboxId, subject: email.subject }).toEqual({
        sameId: false,
        subject: 'Folder target',
      });
    });
  });
});
