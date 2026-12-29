import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { acquireClaim, releaseClaim, renewClaim, startClaimRenewal } from './file-claim.js';

describe('acquireClaim', () => {
  let root: string;
  let lockPath: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-claim-'));
    lockPath = path.join(root, 'entry.lock');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  // Without the second create, a free lock waits one more check cycle for nothing.
  it('should take a lock its holder released between the failed create and the age check', async () => {
    await fs.writeFile(lockPath, 'holder', { flag: 'wx' });
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementationOnce(async (file, options) => {
      await fs.unlink(lockPath);
      return lstat(file, options as { bigint?: false });
    });
    const token = await acquireClaim(lockPath, 60_000);
    expect(await fs.readFile(lockPath, 'utf8').catch(() => 'gone')).toBe(token ?? 'no token');
  });

  // Under umask 077 a create without a mode also lands at 0600, so the umask is pinned to common values.
  it.skipIf(process.platform === 'win32').each([
    ['022', 0o022],
    ['002', 0o002],
  ] as const)(
    'should create the lock readable by its owner only under umask %s',
    async (_label, mask) => {
      const previous = process.umask(mask);
      try {
        await acquireClaim(lockPath, 60_000);
      } finally {
        process.umask(previous);
      }
      // eslint-disable-next-line no-bitwise
      expect((await fs.stat(lockPath)).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'should create the lock it takes from a dead holder readable by its owner only',
    async () => {
      await fs.writeFile(lockPath, 'dead holder', { flag: 'wx' });
      const abandonedAt = new Date(Date.now() - 120_000);
      await fs.utimes(lockPath, abandonedAt, abandonedAt);
      const previous = process.umask(0o022);
      try {
        await acquireClaim(lockPath, 60_000);
      } finally {
        process.umask(previous);
      }
      // eslint-disable-next-line no-bitwise
      expect((await fs.stat(lockPath)).mode & 0o777).toBe(0o600);
    },
  );

  // A lock a pre-fix process left at 0644 is readable by other users for as long as it is held.
  it.skipIf(process.platform === 'win32')(
    'should set a live lock left readable by others to owner-only',
    async () => {
      await fs.writeFile(lockPath, 'holder', { flag: 'wx', mode: 0o644 });
      await fs.chmod(lockPath, 0o644);
      expect(await acquireClaim(lockPath, 60_000)).toBeUndefined();
      // eslint-disable-next-line no-bitwise
      expect((await fs.stat(lockPath)).mode & 0o777).toBe(0o600);
      expect(await fs.readFile(lockPath, 'utf8')).toBe('holder');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'should not take a fresh symlinked lock even when its target is stale',
    async () => {
      const target = path.join(root, 'target');
      await fs.writeFile(target, 'holder');
      await fs.chmod(target, 0o644);
      const stale = new Date(Date.UTC(2020, 0, 1));
      await fs.utimes(target, stale, stale);
      await fs.symlink(target, lockPath);
      const { mtimeMs } = await fs.lstat(lockPath);
      expect(await acquireClaim(lockPath, 60_000, mtimeMs)).toBeUndefined();
      // eslint-disable-next-line no-bitwise
      expect((await fs.stat(target)).mode & 0o777).toBe(0o644);
    },
  );

  async function writeStaleLock(): Promise<void> {
    await fs.writeFile(lockPath, 'dead holder', { flag: 'wx' });
    const abandonedAt = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, abandonedAt, abandonedAt);
  }

  /**
   * Holds the first rename of the lock until a second caller also found it
   * stale, then runs both renames in that order before either caller resumes.
   */
  function parkBothBeforeEitherResumes(): void {
    const rename = fs.rename.bind(fs);
    type Done = (outcome: Error | undefined) => void;
    let first: { from: PathLike; to: PathLike; done: Done } | undefined;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (first === undefined) {
        const outcome = await new Promise<Error | undefined>((resolve) => {
          first = { from, to, done: resolve };
        });
        if (outcome !== undefined) throw outcome;
        return;
      }
      const failure = (err: Error) => err;
      const firstOutcome = await rename(first.from, first.to).then(() => undefined, failure);
      const ownOutcome = await rename(from, to).then(() => undefined, failure);
      first.done(firstOutcome);
      if (ownOutcome !== undefined) throw ownOutcome;
    });
  }

  // Two scheduler checks that both see a dead holder's lock must not both send the email.
  it('should give a stale lock to exactly one of two concurrent callers', async () => {
    await writeStaleLock();
    parkBothBeforeEitherResumes();
    const tokens = await Promise.all([
      acquireClaim(lockPath, 60_000),
      acquireClaim(lockPath, 60_000),
    ]);
    const winners = tokens.filter((token) => token !== undefined);
    expect({ winners: winners.length, lock: await fs.readFile(lockPath, 'utf8') }).toEqual({
      winners: 1,
      lock: winners[0],
    });
  });

  it('should not take a lock another process created right after the stale one was parked', async () => {
    await writeStaleLock();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      await rename(from, to);
      await fs.writeFile(lockPath, 'other process', { flag: 'wx' });
    });
    const token = await acquireClaim(lockPath, 60_000);
    expect({ token, lock: await fs.readFile(lockPath, 'utf8') }).toEqual({
      token: undefined,
      lock: 'other process',
    });
  });

  // Each steal parks the old lock under a new name, so a parked copy left behind would pile up.
  it('should leave no parked copy behind after taking a stale lock', async () => {
    await writeStaleLock();
    await acquireClaim(lockPath, 60_000);
    expect(await fs.readdir(root)).toEqual(['entry.lock']);
  });

  // The holder renewed just before the park, so the lock goes back. Its parked copy must not stay.
  it('should leave no parked copy behind when the parked claim was renewed', async () => {
    await writeStaleLock();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      const renewedAt = new Date();
      await fs.utimes(from, renewedAt, renewedAt);
      await rename(from, to);
    });
    const token = await acquireClaim(lockPath, 60_000);
    expect({ token, names: await fs.readdir(root) }).toEqual({
      token: undefined,
      names: ['entry.lock'],
    });
  });

  // A token for a lock someone else holds would let two checks send the same email.
  it('should not take a lock a rival created after the holder released it', async () => {
    await fs.writeFile(lockPath, 'holder', { flag: 'wx' });
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementationOnce(async (file, options) => {
      await fs.unlink(lockPath);
      try {
        return await lstat(file, options as { bigint?: false });
      } finally {
        await fs.writeFile(lockPath, 'rival', { flag: 'wx' });
      }
    });
    const token = await acquireClaim(lockPath, 60_000);
    expect({ token, lock: await fs.readFile(lockPath, 'utf8') }).toEqual({
      token: undefined,
      lock: 'rival',
    });
  });

  // Reported as busy, an unwritable queue would skip its emails without an error.
  it('should reject when the lock cannot be created for a reason other than EEXIST', async () => {
    await expect(
      acquireClaim(path.join(root, 'missing-dir', 'entry.lock'), 60_000),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // While a live lock is parked its path is empty, so a third process could take it from its holder.
  it('should not park a claim that is still fresh', async () => {
    await fs.writeFile(lockPath, 'holder', { flag: 'wx' });
    const rename = fs.rename.bind(fs);
    const renames: string[] = [];
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      renames.push(String(from));
      await rename(from, to);
    });
    const token = await acquireClaim(lockPath, 60_000);
    expect({ token, renames, lock: await fs.readFile(lockPath, 'utf8') }).toEqual({
      token: undefined,
      renames: [],
      lock: 'holder',
    });
  });

  it('should reject when a stale lock cannot be parked for a reason other than ENOENT', async () => {
    await writeStaleLock();
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(
      Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' }),
    );
    await expect(acquireClaim(lockPath, 60_000)).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('should reject when a renewed lock cannot be put back for a reason other than EEXIST', async () => {
    await writeStaleLock();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      const renewedAt = new Date();
      await fs.utimes(from, renewedAt, renewedAt);
      await rename(from, to);
    });
    vi.spyOn(fs, 'link').mockRejectedValueOnce(
      Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }),
    );
    await expect(acquireClaim(lockPath, 60_000)).rejects.toMatchObject({ code: 'EPERM' });
  });
});

describe('releaseClaim', () => {
  let root: string;
  let lockPath: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-release-'));
    lockPath = path.join(root, 'entry.lock');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  // Release runs after the send. Throwing there would fail a check whose email went out.
  it('should resolve when the lock is already gone', async () => {
    await expect(releaseClaim(lockPath, 'token')).resolves.toBeUndefined();
  });

  it('should resolve when the lock disappears after its token was read', async () => {
    await fs.writeFile(lockPath, 'token', { flag: 'wx' });
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementationOnce(async (file) => {
      await unlink(lockPath);
      await unlink(file);
    });
    await expect(releaseClaim(lockPath, 'token')).resolves.toBeUndefined();
    await expect(fs.lstat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')(
    'should never release a symlink even if the target holds the token',
    async () => {
      const target = path.join(root, 'target');
      await fs.writeFile(target, 'token');
      await fs.symlink(target, lockPath);
      await releaseClaim(lockPath, 'token');
      expect(await fs.readlink(lockPath)).toBe(target);
    },
  );
});

describe('claim renewal', () => {
  let root: string;
  let lockPath: string;
  let token: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-renew-'));
    lockPath = path.join(root, 'entry.lock');
    await acquireClaim(lockPath, 60_000);
    token = await fs.readFile(lockPath, 'utf8');
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(Date.UTC(2030, 0, 1));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32').each(['before', 'after'])(
    'should not redirect a renewal when a symlink replaces the lock just %s open',
    async (when) => {
      const original = path.join(root, 'original');
      const target = path.join(root, 'target');
      await fs.chmod(lockPath, 0o644);
      await fs.writeFile(target, token);
      await fs.chmod(target, 0o644);
      const { mode, mtimeMs } = await fs.stat(target);
      const open = fs.open.bind(fs);
      vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
        const handle = when === 'after' ? await open(...args) : undefined;
        await fs.rename(lockPath, original);
        await fs.symlink(target, lockPath);
        return handle ?? open(...args);
      });
      expect(await renewClaim(lockPath, token, Date.now())).toBe(false);
      expect(await fs.readlink(lockPath)).toBe(target);
      expect(await fs.stat(target)).toMatchObject({ mode, mtimeMs });
      if (when === 'after') {
        const renewed = await fs.stat(original);
        expect([renewed.mode % 0o1000, renewed.mtimeMs]).toEqual([0o600, Date.now()]);
      }
    },
  );

  it('should refuse to renew a directory', async () => {
    await fs.unlink(lockPath);
    await fs.mkdir(lockPath);
    const { mode, mtimeMs } = await fs.stat(lockPath);
    expect(await renewClaim(lockPath, token, Date.now())).toBe(false);
    expect(await fs.stat(lockPath)).toMatchObject({ mode, mtimeMs });
  });

  it.skipIf(process.platform === 'win32')(
    'should finish renewing a lock left readable by others before stopping',
    async () => {
      await fs.chmod(lockPath, 0o644);
      const stop = startClaimRenewal(lockPath, token, 1_000);
      vi.advanceTimersByTime(1_000);
      await stop();
      const { mode, mtimeMs } = await fs.stat(lockPath);
      expect({ mode: mode % 0o1000, mtimeMs }).toEqual({ mode: 0o600, mtimeMs: Date.now() });
    },
  );

  it.skipIf(process.platform === 'win32').each(['a new holder', 'a symlink'])(
    'should leave permissions and mtime alone when %s replaces the lock',
    async (replacement) => {
      const stop = startClaimRenewal(lockPath, token, 1_000);
      if (replacement === 'a symlink') {
        const target = path.join(root, 'target');
        await fs.rename(lockPath, target);
        await fs.symlink(target, lockPath);
      } else {
        await fs.unlink(lockPath);
        await acquireClaim(lockPath, 60_000);
      }
      await fs.chmod(lockPath, 0o644);
      const { mode, mtimeMs } = await fs.stat(lockPath);
      vi.advanceTimersByTime(1_000);
      await stop();
      expect(await fs.stat(lockPath)).toMatchObject({ mode, mtimeMs });
    },
  );

  // The renewal timer must not keep a CLI process alive after its work is done.
  it('should not hold the process open with its renewal timer', async () => {
    vi.useRealTimers();
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const stop = startClaimRenewal(lockPath, token, 1_000);
    try {
      const timer = intervals.mock.results[0]?.value as NodeJS.Timeout | undefined;
      expect(timer?.hasRef()).toBe(false);
    } finally {
      await stop();
    }
  });

  // Node 24 ends the process on an unhandled rejection, and a lock can vanish while its holder sends.
  it('should stop cleanly when the lock vanishes before renewal', async () => {
    const stop = startClaimRenewal(lockPath, token, 1_000);
    await fs.unlink(lockPath);
    vi.advanceTimersByTime(1_000);
    await stop();
    expect(vi.getTimerCount()).toBe(0);
    await expect(fs.lstat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
