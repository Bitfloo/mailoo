/**
 * The calendar-attachments parent is tightened before a per-message folder is
 * used, so a group member cannot swap that folder for a symlink and catch the write.
 */

import fs, { chmod, lstat, mkdir, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { dataHome } = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir: osTmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(osTmpdir(), 'mailoo-cal-attach-'));
  process.env.XDG_DATA_HOME = dir;
  return { dataHome: dir };
});

afterAll(async () => {
  await rm(dataHome, { recursive: true, force: true });
});

const { CALENDAR_ATTACHMENTS_DIR } = await import('../config/xdg.js');
const { default: prepareCalendarAttachmentDir } = await import('./calendar-attachments.js');
const { attachmentNode, mixedStructure, twinAttachmentStructure } = await import(
  '../test-support/imap-bodystructure.js'
);
const {
  createMockConnectionManager,
  createMockImapClient,
  downloadReturnsPartName,
  fetchOneByUid,
} = await import('../test-support/imap-client-fake.js');
const { default: ImapService } = await import('../services/imap.service.js');

describe.skipIf(process.platform === 'win32')('prepareCalendarAttachmentDir', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: InstanceType<typeof ImapService>;

  beforeEach(() => {
    client = createMockImapClient();
    service = new ImapService(createMockConnectionManager(client));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(CALENDAR_ATTACHMENTS_DIR, { recursive: true, force: true });
  });

  async function modeOf(target: string): Promise<number> {
    // eslint-disable-next-line no-bitwise
    return (await (await import('node:fs/promises')).stat(target)).mode & 0o777;
  }

  it('should create a missing calendar-attachments directory for its owner only', async () => {
    const previous = process.umask(0o022);
    try {
      const destDir = await prepareCalendarAttachmentDir('work', '7');
      expect(destDir).toBe(path.join(CALENDAR_ATTACHMENTS_DIR, 'work-7'));
    } finally {
      process.umask(previous);
    }
    expect(await modeOf(CALENDAR_ATTACHMENTS_DIR)).toBe(0o700);
  });

  it('should give two emails with the same UID in different folders different directories', async () => {
    const dirs = await Promise.all(
      // The last two differ only in characters that a directory name cannot keep.
      ['INBOX', 'Projects', 'Work/A', 'Work.A'].map(async (mailbox) =>
        prepareCalendarAttachmentDir('work', '7', mailbox),
      ),
    );
    expect(new Set(dirs).size).toBe(4);
  });

  // IMAP names INBOX in any letter case, and its directories have no folder suffix.
  it('should use one directory for INBOX in any letter case', async () => {
    expect(await prepareCalendarAttachmentDir('work', '7', 'Inbox')).toBe(
      await prepareCalendarAttachmentDir('work', '7', 'INBOX'),
    );
  });

  it('should set a calendar-attachments directory left at 0775 to owner-only', async () => {
    await mkdir(CALENDAR_ATTACHMENTS_DIR, { recursive: true });
    await chmod(CALENDAR_ATTACHMENTS_DIR, 0o775);
    await prepareCalendarAttachmentDir('work', '7');
    expect(await modeOf(CALENDAR_ATTACHMENTS_DIR)).toBe(0o700);
  });

  it.skipIf(process.getuid === undefined)(
    'should reject another user’s directory before changing its permissions',
    async () => {
      await mkdir(CALENDAR_ATTACHMENTS_DIR, { recursive: true });
      await chmod(CALENDAR_ATTACHMENTS_DIR, 0o775);
      const { uid } = await lstat(CALENDAR_ATTACHMENTS_DIR);
      vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
      await expect(prepareCalendarAttachmentDir('work', '7')).rejects.toThrow(
        /attachments directory/,
      );
      expect(await modeOf(CALENDAR_ATTACHMENTS_DIR)).toBe(0o775);
    },
  );

  it.each(['before', 'after'])(
    'should reject a link planted %s mkdir without touching its target',
    async (when) => {
      const target = await fs.mkdtemp(path.join(dataHome, 'outside-'));
      await chmod(target, 0o775);
      if (when === 'before') {
        await mkdir(path.dirname(CALENDAR_ATTACHMENTS_DIR), { recursive: true });
        await symlink(target, CALENDAR_ATTACHMENTS_DIR);
      } else {
        vi.spyOn(fs, 'mkdir').mockImplementation(async (dir, options) => {
          const created = await mkdir(dir, options);
          if (dir === CALENDAR_ATTACHMENTS_DIR) {
            await fs.rmdir(dir);
            await symlink(target, dir);
          }
          return created;
        });
      }
      await expect(prepareCalendarAttachmentDir('work', '7')).rejects.toThrow(
        /attachments directory/,
      );
      expect(await modeOf(target)).toBe(0o775);
      expect(await readdir(target)).toEqual([]);
      expect(await fs.readlink(CALENDAR_ATTACHMENTS_DIR)).toBe(target);
    },
  );

  it('should refuse a write when the per-message folder is a symlink under a 0775 parent', async () => {
    const elsewhere = path.join(tmpdir(), `mailoo-cal-planted-${Date.now()}`);
    await mkdir(elsewhere);
    try {
      await mkdir(CALENDAR_ATTACHMENTS_DIR, { recursive: true });
      await chmod(CALENDAR_ATTACHMENTS_DIR, 0o775);
      const destDir = path.join(CALENDAR_ATTACHMENTS_DIR, 'work-7');
      await symlink(elsewhere, destDir);
      await prepareCalendarAttachmentDir('work', '7');
      fetchOneByUid(client, { uid: 9, bodyStructure: twinAttachmentStructure('a.txt') });
      downloadReturnsPartName(client);
      await expect(service.saveEmailAttachments('test', '9', 'INBOX', destDir)).rejects.toThrow(
        /attachments directory/,
      );
      expect(await readdir(elsewhere)).toEqual([]);
      expect((await lstat(destDir)).isSymbolicLink()).toBe(true);
      expect(await modeOf(CALENDAR_ATTACHMENTS_DIR)).toBe(0o700);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('should not create the per-message folder when no attachment qualifies', async () => {
    fetchOneByUid(client, {
      uid: 9,
      bodyStructure: mixedStructure(
        attachmentNode('2', 'invite.ics', { type: 'application/ics', size: 434 }),
      ),
    });
    downloadReturnsPartName(client);
    const destDir = await prepareCalendarAttachmentDir('work', '7');
    await service.saveEmailAttachments('test', '9', 'INBOX', destDir);
    await expect(lstat(destDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await modeOf(CALENDAR_ATTACHMENTS_DIR)).toBe(0o700);
  });
});
