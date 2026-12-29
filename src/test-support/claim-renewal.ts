import fs from 'node:fs/promises';

/** Advancing fake timers starts the renewal but does not wait for its filesystem I/O. */
export default function trackClaimRenewal(): (file: string, withinMs: number) => Promise<void> {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: Date.UTC(2030, 0, 1) });
  const interval = globalThis.setInterval;
  let renewal: unknown;
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((tick: () => unknown, ms) =>
    interval(() => {
      renewal = tick();
    }, ms),
  );
  return async (file, withinMs) => {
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
  };
}
