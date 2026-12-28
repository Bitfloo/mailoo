import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import withFullDisk from '../test-support/full-disk.js';
import withTrackedUtimes from '../test-support/tracked-utimes.js';

const stateHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-calendar-state-'));
vi.stubEnv('XDG_STATE_HOME', stateHome);

const { CALENDAR_STATE_FILE } = await import('../config/xdg.js');
const {
  CALENDAR_LOCK_FILE: lockPath,
  CALENDAR_LOCK_RENEW_MS,
  CALENDAR_LOCK_STALE_MS,
  isCalendarProcessed,
  markCalendarProcessed,
} = await import('./calendar-state.js');

const stateDir = path.dirname(CALENDAR_STATE_FILE);

afterEach(async () => {
  await fs.rm(stateDir, { recursive: true, force: true });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(stateHome, { recursive: true, force: true });
});

describe('calendar state file', () => {
  it('should keep earlier entries when the disk fills while saving a new one', async () => {
    await markCalendarProcessed('personal', '1', 'event');
    await withFullDisk(
      (data) => data.includes('processedEmails'),
      async () => {
        await markCalendarProcessed('personal', '2', 'event').catch(() => undefined);
      },
    );
    expect(await isCalendarProcessed('personal', '1')).toBe(true);
  });

  // The first write may be what creates the Mailoo state directory.
  it.skipIf(process.platform === 'win32')(
    'should create a missing state directory for its owner only',
    async () => {
      const previous = process.umask(0o022);
      try {
        await markCalendarProcessed('personal', '1', 'event');
      } finally {
        process.umask(previous);
      }
      // eslint-disable-next-line no-bitwise
      expect((await fs.stat(stateDir)).mode & 0o777).toBe(0o700);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'should tighten a state directory left open to the group',
    async () => {
      await fs.mkdir(stateDir, { recursive: true });
      await fs.chmod(stateDir, 0o775);
      await markCalendarProcessed('personal', '1', 'event');
      // eslint-disable-next-line no-bitwise
      expect((await fs.stat(stateDir)).mode & 0o777).toBe(0o700);
    },
  );

  it('should report a damaged state file instead of reading it as empty', async () => {
    // A truncated write leaves this shape. Reading it as empty re-adds every calendar event.
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(CALENDAR_STATE_FILE, '{\n  "processedEmails": {\n    "personal__1"');
    await expect(isCalendarProcessed('personal', '1')).rejects.toThrow(/calendar-processed\.json/);
  });

  it('should read a missing state file as no processed emails', async () => {
    expect(await isCalendarProcessed('personal', '1')).toBe(false);
  });

  // The file outlives the process. A changed key would let the hooks add every calendar event again.
  it('should store an entry under the account with spaces as one underscore, with its action and title', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2028-01-15T00:00:00.000Z'));
    try {
      await markCalendarProcessed('Work  Account', '7', 'both', 'Lunch');
    } finally {
      vi.useRealTimers();
    }
    const saved = JSON.parse(await fs.readFile(CALENDAR_STATE_FILE, 'utf8')) as unknown;
    expect(saved).toEqual({
      processedEmails: {
        Work_Account__7: {
          processedAt: '2028-01-15T00:00:00.000Z',
          action: 'both',
          title: 'Lunch',
        },
      },
    });
  });
});

describe('calendar state per folder', () => {
  it('should find a moved message only in the account that processed it', async () => {
    const identity = { messageId: '<shared@example.com>' };
    await markCalendarProcessed('personal', '30', 'event', 'Kickoff', 'INBOX', identity);
    expect({
      personal: await isCalendarProcessed('personal', '9', 'Meetings', identity),
      work: await isCalendarProcessed('work', '9', 'Meetings', identity),
    }).toEqual({ personal: true, work: false });
  });

  it('should not take an email for processed when another folder has one with the same UID', async () => {
    await markCalendarProcessed('personal', '30', 'event', 'Kickoff', 'INBOX');
    expect(await isCalendarProcessed('personal', '30', 'Projects')).toBe(false);
  });

  it('should find an email processed in a folder other than INBOX', async () => {
    await markCalendarProcessed('personal', '30', 'event', 'Kickoff', 'Projects');
    expect(await isCalendarProcessed('personal', '30', 'Projects')).toBe(true);
  });

  // RFC 3501 5.1: INBOX is case-insensitive, and watcher.folders is used as written.
  it.each(['INBOX', 'Inbox'])(
    'should honour an entry an earlier version wrote when the email is in %s',
    async (mailbox) => {
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(
        CALENDAR_STATE_FILE,
        JSON.stringify({
          processedEmails: {
            personal__165: { processedAt: '2026-10-05T08:00:00.000Z', action: 'event' },
          },
        }),
      );
      expect(await isCalendarProcessed('personal', '165', mailbox)).toBe(true);
    },
  );
});

/**
 * Holds the first read of the state file until the other writer has read it
 * too (no lock) or found the lock taken, so two read-modify-writes overlap.
 */
async function withOverlappingWriters(body: () => Promise<void>): Promise<void> {
  let reads = 0;
  let releaseFirst: () => void = () => {};
  const firstMayFinish = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const read = fs.readFile.bind(fs);
  const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
    const content = await read(file, options as { encoding: 'utf8' });
    if (file === CALENDAR_STATE_FILE) {
      reads += 1;
      if (reads === 1) await firstMayFinish;
      else releaseFirst();
    }
    return content;
  });
  const stat = fs.stat.bind(fs);
  const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (file, options) => {
    // A writer that finds the lock taken stats it before it waits.
    if (file === lockPath) releaseFirst();
    return stat(file, options as { bigint?: false });
  });
  try {
    await body();
  } finally {
    readSpy.mockRestore();
    statSpy.mockRestore();
  }
}

describe('calendar state lock', () => {
  it('should keep both entries when two processes mark emails at the same time', async () => {
    await markCalendarProcessed('personal', '0', 'event');
    await withOverlappingWriters(async () => {
      await Promise.all([
        markCalendarProcessed('personal', '1', 'event'),
        markCalendarProcessed('personal', '2', 'reminder'),
      ]);
    });
    expect([
      await isCalendarProcessed('personal', '1'),
      await isCalendarProcessed('personal', '2'),
    ]).toEqual([true, true]);
  });

  it('should refuse to mark an email while a live lock stays busy', async () => {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(lockPath, 'held', { flag: 'wx' });
    const error = await markCalendarProcessed('personal', '1', 'event').then(
      () => undefined,
      (err: unknown) => String(err),
    );
    expect({
      error,
      stored: await isCalendarProcessed('personal', '1'),
      lock: await fs.readFile(lockPath, 'utf8'),
    }).toEqual({ error: expect.stringMatching(/busy/), stored: false, lock: 'held' });
  });

  it('should free the lock once an email is marked', async () => {
    await markCalendarProcessed('personal', '1', 'event');
    const lockAfterFirst = await fs.access(lockPath).then(
      () => 'present',
      () => 'gone',
    );
    await markCalendarProcessed('personal', '2', 'event');
    expect({
      lockAfterFirst,
      stored: [
        await isCalendarProcessed('personal', '1'),
        await isCalendarProcessed('personal', '2'),
      ],
    }).toEqual({ lockAfterFirst: 'gone', stored: [true, true] });
  });

  it('should take a lock older than the stale window', async () => {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(lockPath, 'abandoned', { flag: 'wx' });
    const abandonedAt = new Date(Date.now() - CALENDAR_LOCK_STALE_MS - 60_000);
    await fs.utimes(lockPath, abandonedAt, abandonedAt);
    await markCalendarProcessed('personal', '1', 'event');
    expect({
      stored: await isCalendarProcessed('personal', '1'),
      lock: await fs.readFile(lockPath, 'utf8').catch(() => 'gone'),
    }).toEqual({ stored: true, lock: 'gone' });
  });
});

// Literals, not CALENDAR_LOCK_STALE_MS: a dead holder may block calendar writes for ten seconds.
describe('calendar state lock window', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Whether marking an email succeeds while another holder's lock is ageMs old. */
  async function marksPastLockAged(ageMs: number): Promise<boolean> {
    // Only Date is fake, so the lock's age stays exact while the retries wait in real time.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2028-01-15T00:00:00.000Z'));
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(lockPath, 'held', { flag: 'wx' });
    const lockedAt = new Date(Date.now() - ageMs);
    await fs.utimes(lockPath, lockedAt, lockedAt);
    return markCalendarProcessed('personal', '1', 'event').then(
      () => true,
      () => false,
    );
  }

  // Half a second outside the window, so a window lengthened past it would keep the lock.
  it('should take a lock 10 500 ms old', async () => {
    expect(await marksPastLockAged(10_500)).toBe(true);
  });

  // Half a second inside the window, so a window shortened to 9 s would take it.
  it('should refuse a lock 9 500 ms old as busy', async () => {
    expect(await marksPastLockAged(9_500)).toBe(false);
  });

  it('should renew the lock within 2 s while a write still holds it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    let markHeld: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    let finish: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const read = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
      if (file === CALENDAR_STATE_FILE) {
        markHeld();
        await finished;
      }
      return read(file, options as { encoding: 'utf8' });
    });
    const mtime = async () => (await fs.stat(lockPath)).mtimeMs;
    try {
      const marking = markCalendarProcessed('personal', '1', 'event');
      await held;
      const before = await mtime();
      await vi.advanceTimersByTimeAsync(2_000);
      // The renewal is not awaited by its timer, so poll on the real clock until it lands.
      const deadline = performance.now() + 1_000;
      let after = await mtime();
      while (after === before && performance.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        after = await mtime(); // eslint-disable-line no-await-in-loop
      }
      finish();
      await marking;
      expect(after).toBeGreaterThan(before);
    } finally {
      finish();
      spy.mockRestore();
    }
  });

  // A renewal left running would keep refreshing whichever lock sits at that path,
  // so a later holder that died would block calendar writes for as long as this process lives.
  it('should stop renewing the lock once the write finished', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2028-01-15T00:00:00.000Z'));
    await withTrackedUtimes(async (settled) => {
      await markCalendarProcessed('personal', '1', 'event');
      await fs.writeFile(lockPath, 'another process', { flag: 'wx' });
      const takenAt = new Date(Date.now() - 1_000);
      await fs.utimes(lockPath, takenAt, takenAt);
      const before = (await fs.stat(lockPath)).mtimeMs;
      await vi.advanceTimersByTimeAsync(CALENDAR_LOCK_RENEW_MS * 4);
      await settled();
      expect((await fs.stat(lockPath)).mtimeMs).toBe(before);
    });
  });
});
