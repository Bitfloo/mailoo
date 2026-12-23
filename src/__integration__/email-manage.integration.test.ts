import type ImapService from '../services/imap.service.js';
import type { TestServices } from './helpers/index.js';
import {
  buildTestAccount,
  createTestServices,
  seedEmail,
  seedEmails,
  TEST_ACCOUNT_NAME,
  waitForDelivery,
} from './helpers/index.js';

describe('Email Management Operations', () => {
  let services: TestServices;

  beforeAll(async () => {
    services = createTestServices(buildTestAccount());
    // GreenMail doesn't auto-create Trash — create it for delete tests
    try {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'Trash');
    } catch {
      // Already exists
    }
  });

  afterAll(async () => {
    await services.connections.closeAll();
  });

  // ---------------------------------------------------------------------------
  // setFlags (mark_email)
  // ---------------------------------------------------------------------------

  describe('setFlags', () => {
    it('should mark an email as read', async () => {
      await seedEmail({ subject: 'Mark read test' });
      await waitForDelivery('Mark read test');

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Mark read test',
      });
      const emailId = list.items[0].id;

      await services.imapService.setFlags(TEST_ACCOUNT_NAME, emailId, 'INBOX', 'read');

      const flags = await services.imapService.getEmailFlags(TEST_ACCOUNT_NAME, emailId);
      expect(flags.seen).toBe(true);
    });

    it('should mark an email as unread', async () => {
      await seedEmail({ subject: 'Mark unread test' });
      await waitForDelivery('Mark unread test');

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Mark unread test',
      });
      const emailId = list.items[0].id;

      // First mark read, then unread
      await services.imapService.setFlags(TEST_ACCOUNT_NAME, emailId, 'INBOX', 'read');
      await services.imapService.setFlags(TEST_ACCOUNT_NAME, emailId, 'INBOX', 'unread');

      const flags = await services.imapService.getEmailFlags(TEST_ACCOUNT_NAME, emailId);
      expect(flags.seen).toBe(false);
    });

    it('should flag an email', async () => {
      await seedEmail({ subject: 'Flag test' });
      await waitForDelivery('Flag test');

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Flag test',
      });
      const emailId = list.items[0].id;

      await services.imapService.setFlags(TEST_ACCOUNT_NAME, emailId, 'INBOX', 'flag');

      const flags = await services.imapService.getEmailFlags(TEST_ACCOUNT_NAME, emailId);
      expect(flags.flagged).toBe(true);
    });

    it('should unflag an email', async () => {
      await seedEmail({ subject: 'Unflag test' });
      await waitForDelivery('Unflag test');

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Unflag test',
      });
      const emailId = list.items[0].id;

      await services.imapService.setFlags(TEST_ACCOUNT_NAME, emailId, 'INBOX', 'flag');
      await services.imapService.setFlags(TEST_ACCOUNT_NAME, emailId, 'INBOX', 'unflag');

      const flags = await services.imapService.getEmailFlags(TEST_ACCOUNT_NAME, emailId);
      expect(flags.flagged).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // move_email
  // ---------------------------------------------------------------------------

  describe('moveEmail', () => {
    it('should move an email to another folder', async () => {
      // Create destination folder
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'TestArchive');

      await seedEmail({ subject: 'Move test email' });
      await waitForDelivery('Move test email');

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Move test email',
      });
      const emailId = list.items[0].id;

      await services.imapService.moveEmail(TEST_ACCOUNT_NAME, emailId, 'INBOX', 'TestArchive');

      // Verify email is in destination
      const destList = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        mailbox: 'TestArchive',
      });
      expect(destList.items.length).toBeGreaterThanOrEqual(1);

      // Cleanup
      await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'TestArchive');
    });

    it('should move a message into a mailbox named with parentheses and read it back', async () => {
      const mailbox = 'Archive (2024)';
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, mailbox);
      try {
        await seedEmail({ subject: 'Paren mailbox email' });
        await waitForDelivery('Paren mailbox email');

        const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
          subject: 'Paren mailbox email',
        });
        const emailId = list.items[0].id;

        await services.imapService.moveEmail(TEST_ACCOUNT_NAME, emailId, 'INBOX', mailbox);

        const destList = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
          mailbox,
          subject: 'Paren mailbox email',
        });
        expect(destList.items.length).toBeGreaterThanOrEqual(1);

        const moved = await services.imapService.getEmail(
          TEST_ACCOUNT_NAME,
          destList.items[0].id,
          mailbox,
        );
        expect(moved.subject).toBe('Paren mailbox email');
      } finally {
        await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, mailbox);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // delete_email
  // ---------------------------------------------------------------------------

  describe('deleteEmail', () => {
    it('should delete an email (move to Trash)', async () => {
      await seedEmail({ subject: 'Delete test email' });
      await waitForDelivery('Delete test email');

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Delete test email',
      });
      const emailId = list.items[0].id;

      await services.imapService.deleteEmail(TEST_ACCOUNT_NAME, emailId);

      // Verify email is no longer in INBOX
      const afterList = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Delete test email',
      });
      const stillInInbox = afterList.items.find((e) => e.id === emailId);
      expect(stillInInbox).toBeUndefined();
    });

    it('should permanently delete an email', async () => {
      await seedEmail({ subject: 'Permanent delete test' });
      await waitForDelivery('Permanent delete test');

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Permanent delete test',
      });
      const emailId = list.items[0].id;

      await services.imapService.deleteEmail(TEST_ACCOUNT_NAME, emailId, 'INBOX', true);
    });
  });

  // ---------------------------------------------------------------------------
  // find_email_folder
  // ---------------------------------------------------------------------------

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

  // ---------------------------------------------------------------------------
  // bulk operations
  // ---------------------------------------------------------------------------

  describe('bulkSetFlags', () => {
    it('should mark multiple emails as read in bulk', async () => {
      await seedEmails(3, { subject: 'Bulk read test' });
      await waitForDelivery('Bulk read test', { count: 3 });

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Bulk read test',
      });
      const ids = list.items.map((e) => Number.parseInt(e.id, 10));

      const result = await services.imapService.bulkSetFlags(
        TEST_ACCOUNT_NAME,
        ids,
        'INBOX',
        'mark_read',
      );

      expect(result.succeeded).toBe(ids.length);
      expect(result.failed).toBe(0);
    });
  });

  describe('bulkMove', () => {
    it('should move multiple emails in bulk', async () => {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'BulkDest');

      await seedEmails(2, { subject: 'Bulk move test' });
      await waitForDelivery('Bulk move test', { count: 2 });

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Bulk move test',
      });
      const ids = list.items.map((e) => Number.parseInt(e.id, 10));

      const result = await services.imapService.bulkMove(
        TEST_ACCOUNT_NAME,
        ids,
        'INBOX',
        'BulkDest',
      );

      expect(result.succeeded).toBe(ids.length);

      // Cleanup
      await services.imapService.deleteMailbox(TEST_ACCOUNT_NAME, 'BulkDest');
    });
  });

  describe('bulkDelete', () => {
    it('should delete multiple emails in bulk', async () => {
      await seedEmails(2, { subject: 'Bulk delete test' });
      await waitForDelivery('Bulk delete test', { count: 2 });

      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Bulk delete test',
      });
      const ids = list.items.map((e) => Number.parseInt(e.id, 10));

      const result = await services.imapService.bulkDelete(TEST_ACCOUNT_NAME, ids, 'INBOX', true);

      expect(result.succeeded).toBe(ids.length);
    });
  });

  // A fresh folder numbers its messages from UID 1. This account's INBOX holds
  // a UID of the folder too, so an expunge run in INBOX would remove that message.
  describe('bulkDelete from a folder other than INBOX', () => {
    const owner = 'integration-sender';
    const folder = 'Bulk Delete Source';
    let ownerServices: TestServices;

    async function uidsIn(mailbox: string): Promise<number[]> {
      const list = await ownerServices.imapService.listEmails(owner, { mailbox, pageSize: 100 });
      return list.items.map((m) => Number(m.id)).sort((a, b) => a - b);
    }

    beforeAll(async () => {
      // No other test writes to this user's INBOX, so it keeps its low UIDs.
      ownerServices = createTestServices(
        buildTestAccount({
          name: owner,
          email: 'sender@localhost',
          username: 'sender',
          password: 'sender',
        }),
      );
      const subject = 'Bulk delete from a folder';
      await ownerServices.imapService.createMailbox(owner, folder);
      await seedEmails(3, { to: 'sender@localhost', subject });
      await waitForDelivery(subject, { user: 'sender', count: 3 });
      const seeded = await ownerServices.imapService.listEmails(owner, { subject });
      const [, ...toMove] = seeded.items.map((m) => Number(m.id)).sort((a, b) => a - b);
      await ownerServices.imapService.bulkMove(owner, toMove, 'INBOX', folder);
    });

    afterAll(async () => {
      await ownerServices.imapService.deleteMailbox(owner, folder);
      await ownerServices.connections.closeAll();
    });

    it('should expunge only the named folder and leave INBOX untouched', async () => {
      const folderUids = await uidsIn(folder);
      const inboxBefore = await uidsIn('INBOX');
      if (!folderUids.some((uid) => inboxBefore.includes(uid))) {
        throw new Error('fixture expects INBOX to hold a UID of the folder');
      }

      await ownerServices.imapService.bulkDelete(owner, folderUids, folder, true);

      expect({ folder: await uidsIn(folder), inbox: await uidsIn('INBOX') }).toEqual({
        folder: [],
        inbox: inboxBefore,
      });
    });
  });

  // The server answers OK to a change of a UID that is gone, as after a move by another client.
  describe('a message that is no longer in the mailbox', () => {
    async function movedAway(subject: string): Promise<string> {
      await seedEmail({ subject });
      await waitForDelivery(subject);
      const { items } = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { subject });
      await services.imapService.moveEmail(TEST_ACCOUNT_NAME, items[0].id, 'INBOX', 'Trash');
      return items[0].id;
    }

    it.each<[string, (svc: ImapService, id: string) => Promise<void>]>([
      ['a move', async (svc, id) => svc.moveEmail(TEST_ACCOUNT_NAME, id, 'INBOX', 'Trash')],
      ['a delete', async (svc, id) => svc.deleteEmail(TEST_ACCOUNT_NAME, id, 'INBOX')],
      [
        'a permanent delete',
        async (svc, id) => svc.deleteEmail(TEST_ACCOUNT_NAME, id, 'INBOX', true),
      ],
      ['a flag change', async (svc, id) => svc.setFlags(TEST_ACCOUNT_NAME, id, 'INBOX', 'flag')],
    ])('should be reported as not found by %s', async (name, change) => {
      const id = await movedAway(`Gone before ${name}`);

      await expect(change(services.imapService, id)).rejects.toThrow(
        `Email ${id} not found in INBOX`,
      );
    });

    it('should count as failed in a bulk move that moves the others', async () => {
      const gone = Number(await movedAway('Gone before a bulk move'));
      const subject = 'Still here for a bulk move';
      await seedEmail({ subject });
      await waitForDelivery(subject);
      const { items } = await services.imapService.listEmails(TEST_ACCOUNT_NAME, { subject });

      const result = await services.imapService.bulkMove(
        TEST_ACCOUNT_NAME,
        [gone, Number(items[0].id)],
        'INBOX',
        'Trash',
      );

      expect(result).toEqual({
        total: 2,
        succeeded: 1,
        failed: 1,
        errors: [`Not found in INBOX: ${gone}`],
      });
    });
  });

  // A sequence-set is a legal IMAP UID argument and would select every message.
  describe('single-message id checks', () => {
    it('should leave both messages when deleteEmail is given a sequence set', async () => {
      await seedEmail({ subject: 'Keep one sequence check' });
      await seedEmail({ subject: 'Keep two sequence check' });
      await waitForDelivery('sequence check', { count: 2 });

      await expect(
        services.imapService.deleteEmail(TEST_ACCOUNT_NAME, '1:*', 'INBOX', true),
      ).rejects.toThrow(/positive integer UID/);

      const first = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Keep one sequence check',
      });
      const second = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Keep two sequence check',
      });
      expect(first.items.length).toBeGreaterThanOrEqual(1);
      expect(second.items.length).toBeGreaterThanOrEqual(1);
    });

    it('should leave the message unread when the mailbox name contains a line break', async () => {
      await seedEmail({ subject: 'Mailbox line break check' });
      await waitForDelivery('Mailbox line break check');
      const list = await services.imapService.listEmails(TEST_ACCOUNT_NAME, {
        subject: 'Mailbox line break check',
      });
      const emailId = list.items[0].id;

      await expect(
        services.imapService.setFlags(TEST_ACCOUNT_NAME, emailId, 'INBOX\r\nTrash', 'read'),
      ).rejects.toThrow(/control characters/);

      const flags = await services.imapService.getEmailFlags(TEST_ACCOUNT_NAME, emailId);
      expect(flags.seen).toBe(false);
    });
  });
});
