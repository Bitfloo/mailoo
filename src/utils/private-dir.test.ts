import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import ensurePrivateDir, { tightenPrivateDir } from './private-dir.js';

async function modeOf(target: string): Promise<number> {
  // eslint-disable-next-line no-bitwise
  return (await fs.stat(target)).mode & 0o777;
}

describe.skipIf(process.platform === 'win32')('ensurePrivateDir', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mailoo-private-dir-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function underUmask<T>(mask: number, run: () => Promise<T>): Promise<T> {
    const previous = process.umask(mask);
    try {
      return await run();
    } finally {
      process.umask(previous);
    }
  }

  it.each([
    ['022', 0o022],
    ['002', 0o002],
  ] as const)(
    'should create a missing directory for its owner only under umask %s',
    async (_label, mask) => {
      const dir = path.join(root, 'state');
      await underUmask(mask, async () => ensurePrivateDir(dir));
      expect(await modeOf(dir)).toBe(0o700);
    },
  );

  it.each([
    ['755', 0o755],
    ['775', 0o775],
    ['777', 0o777],
    ['750', 0o750],
    ['705', 0o705],
  ] as const)('should tighten an existing directory left at %s', async (_label, mode) => {
    const dir = path.join(root, 'state');
    await fs.mkdir(dir);
    await fs.chmod(dir, mode);
    await ensurePrivateDir(dir);
    expect(await modeOf(dir)).toBe(0o700);
  });

  it('should keep the files in a directory it tightens', async () => {
    const dir = path.join(root, 'state');
    await fs.mkdir(dir);
    await fs.chmod(dir, 0o775);
    await fs.writeFile(path.join(dir, 'kept.json'), '{}');
    await ensurePrivateDir(dir);
    expect(await fs.readFile(path.join(dir, 'kept.json'), 'utf8')).toBe('{}');
  });

  it('should leave a parent that already existed as it was', async () => {
    const parent = path.join(root, 'local-state');
    await fs.mkdir(parent);
    await fs.chmod(parent, 0o755);
    await ensurePrivateDir(path.join(parent, 'mailoo'));
    expect(await modeOf(parent)).toBe(0o755);
  });

  it('should create a missing parent for its owner only', async () => {
    const parent = path.join(root, 'local-state');
    await underUmask(0o022, async () => ensurePrivateDir(path.join(parent, 'mailoo')));
    expect(await modeOf(parent)).toBe(0o700);
  });

  it('should not widen a directory that is stricter than the owner-only mode', async () => {
    const dir = path.join(root, 'state');
    await fs.mkdir(dir);
    await fs.chmod(dir, 0o500);
    await ensurePrivateDir(dir);
    expect(await modeOf(dir)).toBe(0o500);
    await fs.chmod(dir, 0o700);
  });

  it('should leave the target of a symlinked directory as the operator set it', async () => {
    const target = path.join(root, 'elsewhere');
    await fs.mkdir(target);
    await fs.chmod(target, 0o755);
    const link = path.join(root, 'state');
    await fs.symlink(target, link);
    await ensurePrivateDir(link);
    expect(await modeOf(target)).toBe(0o755);
  });

  it('should reject when the path is a file', async () => {
    const file = path.join(root, 'state');
    await fs.writeFile(file, 'x');
    await expect(ensurePrivateDir(file)).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it.each([
    ['755', 0o755],
    ['775', 0o775],
  ] as const)(
    'should tighten an existing directory left at %s without creating anything else',
    async (_label, mode) => {
      const dir = path.join(root, 'state');
      await fs.mkdir(dir);
      await fs.chmod(dir, mode);
      await tightenPrivateDir(dir);
      expect(await modeOf(dir)).toBe(0o700);
      expect(await fs.readdir(dir)).toEqual([]);
    },
  );

  it('should not create a directory that is missing', async () => {
    const dir = path.join(root, 'state');
    await tightenPrivateDir(dir);
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('should treat a path below a file as a directory that is missing', async () => {
    const file = path.join(root, 'plain');
    await fs.writeFile(file, 'x');
    await expect(tightenPrivateDir(path.join(file, 'state'))).resolves.toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)(
    'should reject when the directory cannot be opened',
    async () => {
      const closed = path.join(root, 'closed');
      await fs.mkdir(path.join(closed, 'state'), { recursive: true });
      await fs.chmod(closed, 0o000);
      try {
        await expect(tightenPrivateDir(path.join(closed, 'state'))).rejects.toMatchObject({
          code: 'EACCES',
        });
      } finally {
        await fs.chmod(closed, 0o700);
      }
    },
  );

  it('should leave a file at the path as it was', async () => {
    const file = path.join(root, 'plain');
    await fs.writeFile(file, 'x');
    await fs.chmod(file, 0o644);
    await tightenPrivateDir(file);
    expect(await modeOf(file)).toBe(0o644);
  });
});
