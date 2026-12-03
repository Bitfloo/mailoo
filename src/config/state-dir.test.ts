import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const stateHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-state-dir-'));
vi.stubEnv('XDG_STATE_HOME', stateHome);

const { xdg } = await import('./xdg.js');
const { default: restrictStateDir } = await import('./state-dir.js');

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.chmod(stateHome, 0o700);
  await fs.rm(xdg.state, { recursive: true, force: true });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(stateHome, { recursive: true, force: true });
});

async function modeOf(target: string): Promise<number> {
  // eslint-disable-next-line no-bitwise
  return (await fs.stat(target)).mode & 0o777;
}

describe.skipIf(process.platform === 'win32')('restrictStateDir', () => {
  it('should set an existing state directory left open to the group to owner-only', async () => {
    await fs.mkdir(xdg.state, { recursive: true });
    await fs.chmod(xdg.state, 0o775);
    await restrictStateDir();
    expect(await modeOf(xdg.state)).toBe(0o700);
  });

  it('should not create a missing state directory', async () => {
    await restrictStateDir();
    await expect(fs.stat(xdg.state)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // A directory another user owns cannot be changed, and that must not stop a server start.
  it.skipIf(process.getuid?.() === 0)(
    'should report a directory it cannot inspect by error code only and not throw',
    async () => {
      await fs.chmod(stateHome, 0o000);
      const written: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
      await expect(restrictStateDir()).resolves.toBeUndefined();
      expect(written.join('')).toMatch(/could not restrict the state directory .*EACCES/);
      expect(written.join('')).not.toContain(stateHome);
    },
  );
});
