import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import {
  attachmentNode,
  mixedStructure,
  singlePartAttachment,
  twinAttachmentStructure,
} from '../test-support/imap-bodystructure.js';
import {
  createMockConnectionManager,
  createMockImapClient,
  downloadReturnsPartName,
  fetchOneByUid,
  rejectCommandsDuringFetch,
} from '../test-support/imap-client-fake.js';
import ImapService, { SAVED_ATTACHMENT_MAX_BYTES } from './imap.service.js';

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let connections: ReturnType<typeof createMockConnectionManager>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    connections = createMockConnectionManager(client);
    service = new ImapService(connections);
  });

  describe('saveDraft folder creation', () => {
    const draft = { to: ['reader@example.test'], subject: 'Review', body: 'Please review.' };

    it('should save when another writer creates Drafts between LIST and CREATE', async () => {
      let exists = false;
      client.list.mockImplementation(async () => (exists ? [{ path: 'Drafts' }] : []));
      client.mailboxCreate.mockImplementation(async () => {
        exists = true;
        throw new Error('Mailbox already exists');
      });
      client.append.mockImplementation(async () => {
        if (!exists) throw new Error('Mailbox does not exist');
        return { uid: 41 };
      });
      await expect(service.saveDraft('test', draft)).resolves.toEqual({
        id: 41,
        mailbox: 'Drafts',
      });
    });

    it('should report the server error when creating Drafts is refused and it remains absent', async () => {
      client.list.mockResolvedValue([]);
      client.mailboxCreate.mockRejectedValue(new Error('CREATE permission denied'));
      client.append.mockRejectedValue(new Error('Mailbox does not exist'));
      await expect(service.saveDraft('test', draft)).rejects.toThrow('CREATE permission denied');
    });
  });

  describe('saveEmailAttachments', () => {
    let root: string;

    beforeEach(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-save-unit-'));
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    it('should write each same-named attachment to its own file', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: twinAttachmentStructure('a.txt'),
      });
      downloadReturnsPartName(client);
      const destDir = path.join(root, 'out');

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', destDir);

      const contents = await Promise.all(saved.map(async (s) => fs.readFile(s.localPath, 'utf-8')));
      expect(contents.sort()).toEqual(['body-of-part-2', 'body-of-part-3']);
    });

    // A large part arrives as many stream chunks; the GreenMail fixtures arrive as one.
    it('should write every chunk of a part delivered in several chunks', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'notes.txt')),
      });
      client.download.mockResolvedValue({
        meta: { contentType: 'text/plain' },
        content: Readable.from([Buffer.from('ab'), Buffer.from('cd')]),
      });

      const [saved] = await service.saveEmailAttachments('test', '9', 'INBOX', root);

      expect(await fs.readFile(saved.localPath, 'utf-8')).toBe('abcd');
    });

    it.each([
      ['../../evil.txt', 'evil.txt'],
      ['..\\..\\evil.txt', 'evil.txt'],
      ['..', 'attachment'],
      ['.bashrc', 'bashrc'],
    ])('should keep attachment %j inside the destination as %j', async (filename, expected) => {
      const structure = twinAttachmentStructure(filename);
      structure.childNodes.pop();
      fetchOneByUid(client, { uid: 9, bodyStructure: structure });
      downloadReturnsPartName(client);
      const destDir = path.join(root, 'a', 'b');

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', destDir);

      expect(saved.map((s) => path.relative(destDir, s.localPath))).toEqual([expected]);
    });

    // The size is what was written, not the encoded BODYSTRUCTURE size (16 here).
    it('should return the filename, MIME type, written size and file URL', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(attachmentNode('2', 'notes.txt')),
      });
      downloadReturnsPartName(client);
      const destDir = path.join(root, 'out');
      const localPath = path.join(destDir, 'notes.txt');

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', destDir);

      expect(saved).toEqual([
        {
          filename: 'notes.txt',
          localPath,
          fileUrl: `file://${localPath}`,
          mimeType: 'text/plain',
          size: 'body-of-part-2'.length,
        },
      ]);
    });

    it('should save an attachment at the size limit and skip one a byte over it', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(
          attachmentNode('2', 'at-limit.txt', { size: 16 }),
          attachmentNode('3', 'over-limit.txt', { size: 17 }),
        ),
      });
      downloadReturnsPartName(client);

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', root, 16);

      expect(saved.map((s) => s.filename)).toEqual(['at-limit.txt']);
    });

    // The calendar paths call this without a limit; docs/tools.md states the default.
    it('should skip an attachment a byte over the default limit and save one at it', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(
          attachmentNode('2', 'at.bin', { size: SAVED_ATTACHMENT_MAX_BYTES }),
          attachmentNode('3', 'over.bin', { size: SAVED_ATTACHMENT_MAX_BYTES + 1 }),
        ),
      });
      downloadReturnsPartName(client);

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', root);

      expect(saved.map((s) => s.filename)).toEqual(['at.bin']);
    });

    // Calendar data goes to the calendar, not to the attachment folder. nodemailer
    // and Gmail attach invite.ics as application/ics; a text/calendar part may have any name.
    it('should not write an invite.ics or text/calendar attachment', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(
          attachmentNode('2', 'notes.txt'),
          attachmentNode('3', 'invite.ics', { type: 'application/ics', size: 434 }),
          attachmentNode('4', 'meeting', { type: 'text/calendar' }),
        ),
      });
      downloadReturnsPartName(client);

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', root);

      expect(saved.map((s) => s.filename)).toEqual(['notes.txt']);
    });

    it('should save the other attachments when one part fails to download', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: twinAttachmentStructure('a.txt', 'b.txt'),
      });
      downloadReturnsPartName(client);
      const byPartName = client.download.getMockImplementation();
      client.download.mockImplementation(async (uid: string, part: string, options?: object) => {
        if (part === '2') throw new Error('Command failed: NO [UNAVAILABLE]');
        return byPartName?.(uid, part, options);
      });

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', root);

      expect(saved.map((s) => s.filename)).toEqual(['b.txt']);
    });

    // An empty part number downloads BODY[], the whole message, as the attachment.
    it('should neither download nor save a single-part attachment with no MIME part number', async () => {
      fetchOneByUid(client, { uid: 9, bodyStructure: singlePartAttachment });
      downloadReturnsPartName(client);

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', root);

      expect(saved).toEqual([]);
      expect(client.download).not.toHaveBeenCalled();
    });

    // APFS and NTFS are case-insensitive by default: "A.txt" would overwrite "a.txt".
    it.each([
      ['a.txt', 'A.txt', ['a.txt', 'A-2.txt']],
      ['A.txt', 'a.txt', ['A.txt', 'a-2.txt']],
    ])(
      'should give %s and then %s separate files though they differ only in case',
      async (first, second, expected) => {
        fetchOneByUid(client, { uid: 9, bodyStructure: twinAttachmentStructure(first, second) });
        downloadReturnsPartName(client);

        const saved = await service.saveEmailAttachments('test', '9', 'INBOX', root);

        expect(saved.map((s) => path.basename(s.localPath))).toEqual(expected);
      },
    );

    // The arrival hook saves the attachments of every invite; one with nothing
    // else attached must not leave an empty folder behind.
    it('should not create the destination when no attachment qualifies', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: mixedStructure(
          attachmentNode('2', 'invite.ics', { type: 'application/ics', size: 434 }),
        ),
      });
      downloadReturnsPartName(client);
      const destDir = path.join(root, 'out');

      await service.saveEmailAttachments('test', '9', 'INBOX', destDir);

      await expect(fs.stat(destDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    describe.skipIf(process.platform === 'win32')('modes', () => {
      async function save(destDir: string): Promise<void> {
        fetchOneByUid(client, {
          uid: 9,
          bodyStructure: twinAttachmentStructure('a.txt'),
        });
        downloadReturnsPartName(client);
        const previous = process.umask(0o022);
        try {
          await service.saveEmailAttachments('test', '9', 'INBOX', destDir);
        } finally {
          process.umask(previous);
        }
      }

      async function modeOf(target: string): Promise<number> {
        // eslint-disable-next-line no-bitwise
        return (await fs.stat(target)).mode & 0o777;
      }

      // Calendar attachments are mail content: only their owner may read them.
      it('should create the destination for its owner only and write the files for their owner only', async () => {
        const destDir = path.join(root, 'out');
        await save(destDir);
        const names = await fs.readdir(destDir);
        expect(names.length).toBeGreaterThan(0);
        expect([
          await modeOf(destDir),
          ...(await Promise.all(names.map(async (name) => modeOf(path.join(destDir, name))))),
        ]).toEqual([0o700, ...names.map(() => 0o600)]);
      });

      it('should set an existing destination left open to others to owner-only', async () => {
        const destDir = path.join(root, 'out');
        await fs.mkdir(destDir);
        await fs.chmod(destDir, 0o755);
        await save(destDir);
        expect(await modeOf(destDir)).toBe(0o700);
      });

      it('should set a file an earlier version left readable in the destination to owner-only', async () => {
        const destDir = path.join(root, 'out');
        await fs.mkdir(destDir);
        const earlier = path.join(destDir, 'earlier.pdf');
        await fs.writeFile(earlier, 'old');
        await fs.chmod(earlier, 0o644);
        await save(destDir);
        expect(await modeOf(earlier)).toBe(0o600);
      });

      it('should leave the target of a symlink in the destination as it was', async () => {
        const destDir = path.join(root, 'out');
        await fs.mkdir(destDir);
        const target = path.join(root, 'outside.txt');
        await fs.writeFile(target, 'other');
        await fs.chmod(target, 0o644);
        await fs.symlink(target, path.join(destDir, 'link.txt'));
        await save(destDir);
        expect(await modeOf(target)).toBe(0o644);
      });

      it('should create a missing parent of the destination for its owner only', async () => {
        const parent = path.join(root, 'calendar-attachments');
        await save(path.join(parent, 'out'));
        expect(await modeOf(parent)).toBe(0o700);
      });

      // A 0775 parent lets a group member replace the per-message folder with a symlink
      // before this process tightens the parent. The write must not follow it.
      it('should not write through a dest directory that is a symlink', async () => {
        const parent = path.join(root, 'calendar-attachments');
        const elsewhere = path.join(root, 'planted');
        await fs.mkdir(parent);
        await fs.mkdir(elsewhere);
        await fs.chmod(parent, 0o775);
        const destDir = path.join(parent, 'work-7');
        await fs.symlink(elsewhere, destDir);
        await expect(save(destDir)).rejects.toThrow(/attachments directory/);
        expect(await fs.readdir(elsewhere)).toEqual([]);
        expect(await fs.lstat(destDir)).toMatchObject({ isSymbolicLink: expect.any(Function) });
        expect((await fs.lstat(destDir)).isSymbolicLink()).toBe(true);
        // writeAttachmentParts does not tighten dirname(destDir); the known parent is tightened by the caller.
        expect(await modeOf(parent)).toBe(0o775);
      });

      it('should not write through a planted file symlink in an owner-only dest directory', async () => {
        const destDir = path.join(root, 'out');
        const elsewhere = path.join(root, 'planted-file');
        await fs.mkdir(destDir);
        await fs.mkdir(elsewhere);
        await fs.chmod(destDir, 0o700);
        await fs.symlink(path.join(elsewhere, 'pwned'), path.join(destDir, 'a.txt'));
        fetchOneByUid(client, {
          uid: 9,
          bodyStructure: mixedStructure(attachmentNode('2', 'a.txt')),
        });
        downloadReturnsPartName(client);
        const saved = await service.saveEmailAttachments('test', '9', 'INBOX', destDir);
        expect(saved).toEqual([]);
        expect(await fs.readdir(elsewhere)).toEqual([]);
        expect((await fs.lstat(path.join(destDir, 'a.txt'))).isSymbolicLink()).toBe(true);
      });
    });

    it('should issue no command while a FETCH is open', async () => {
      const message = { uid: 9, bodyStructure: twinAttachmentStructure('a.txt', 'b.txt') };
      fetchOneByUid(client, message);
      downloadReturnsPartName(client);
      const issuedDuringFetch = rejectCommandsDuringFetch(client, [message]);

      await service.saveEmailAttachments('test', '9', 'INBOX', root);

      expect(issuedDuringFetch).toEqual([]);
    });

    // A lock left held makes every later call on the account wait out the lock timeout.
    // imapflow's fetchOne answers false for a UID the mailbox does not hold, and
    // undefined once the connection has dropped and no mailbox is selected.
    it.each([false, undefined])('should save nothing when fetchOne returns %s', async (missing) => {
      client.fetchOne.mockResolvedValue(missing);

      const saved = await service.saveEmailAttachments('test', '9', 'INBOX', root);

      expect(saved).toEqual([]);
    });

    it('should release the mailbox lock once after saving', async () => {
      fetchOneByUid(client, {
        uid: 9,
        bodyStructure: twinAttachmentStructure('a.txt', 'b.txt'),
      });
      downloadReturnsPartName(client);

      await service.saveEmailAttachments('test', '9', 'INBOX', root);

      expect(client._releaseFn).toHaveBeenCalledTimes(1);
    });
  });
});
