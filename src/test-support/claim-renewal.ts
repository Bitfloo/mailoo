import { statSync } from 'node:fs';
import fs from 'node:fs/promises';

const claims = await import('../utils/file-claim.js');

/** Advancing fake timers starts the renewal but does not wait for its filesystem I/O. */
export default function trackClaimRenewal() {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: Date.UTC(2030, 0, 1) });
  const interval = globalThis.setInterval;
  let renewal: unknown;
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((tick: () => unknown, ms) =>
    interval(() => {
      renewal = tick();
    }, ms),
  );
  return async (file: string, withinMs: number, finish: () => Promise<unknown>) => {
    spy.mockRestore();
    expect(vi.getTimerCount()).toBe(1);
    if (process.platform !== 'win32') await fs.chmod(file, 0o644);
    const start = Date.now();
    vi.advanceTimersToNextTimer();
    await renewal;
    const { mtimeMs, mode } = await fs.stat(file);
    expect(Date.now() - start).toBeLessThanOrEqual(withinMs);
    expect(mtimeMs).toBe(Date.now());
    if (process.platform !== 'win32') expect(mode % 0o1000).toBe(0o600);

    // A tick can start just before cancellation, with its I/O still pending.
    const clear = globalThis.clearInterval;
    const clearing = vi.spyOn(globalThis, 'clearInterval').mockImplementationOnce((timer) => {
      vi.advanceTimersToNextTimer();
      clear(timer);
    });
    const release = claims.releaseClaim;
    let mtimeAtRelease: number | undefined;
    const releasing = vi.spyOn(claims, 'releaseClaim').mockImplementationOnce(async (...args) => {
      // eslint-disable-next-line n/no-sync -- an async stat could let a late renewal catch up
      mtimeAtRelease = statSync(file).mtimeMs;
      await release(...args);
    });
    try {
      await finish();
      expect(vi.getTimerCount()).toBe(0);
      expect(mtimeAtRelease).toBeGreaterThan(mtimeMs);
    } finally {
      clearing.mockRestore();
      releasing.mockRestore();
      await renewal;
    }
  };
}
