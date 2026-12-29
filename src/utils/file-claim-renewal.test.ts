import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { acquireClaim, renewClaim, startClaimRenewal } from './file-claim.js';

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
