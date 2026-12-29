import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { repoRoot as root } from './agents/agent-file.js';
import type { RootPackage } from './npm-aliases-fixtures.js';
import { aliasNames, execFileAsync, rootPackage } from './npm-aliases-fixtures.js';

interface AliasPackage extends RootPackage {
  type: string;
  files: string[];
  dependencies: Record<string, string>;
}

/** Build `name` into a scratch dir; the callback sees the dir, which is removed afterwards. */
async function withBuilt<T>(name: string, use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mailoo-alias-'));
  try {
    await execFileAsync('bash', [join(root, 'scripts/build-npm-alias.sh'), name, dir], {
      env: { PATH: process.env.PATH },
    });
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function builtPackage(name: string): Promise<AliasPackage> {
  return withBuilt(
    name,
    async (dir) => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as AliasPackage,
  );
}

describe('npm alias list', () => {
  it('should not be empty', async () => {
    expect((await aliasNames()).length).toBeGreaterThan(0);
  });

  it('should hold each name once', async () => {
    const names = await aliasNames();

    expect(new Set(names).size).toBe(names.length);
  });

  it('should not hold the main package', async () => {
    expect(await aliasNames()).not.toContain((await rootPackage()).name);
  });

  it('should hold only names the build script accepts', async () => {
    // The build script owns the name rule; a copy of its pattern here could drift from it.
    for (const name of await aliasNames()) {
      await expect(withBuilt(name, async () => name)).resolves.toBe(name);
    }
  });
});

describe('build-npm-alias.sh', () => {
  it('should take version, description and keywords from the main package and depend on that exact version', async () => {
    const main = await rootPackage();

    const built = await builtPackage('mailoo-mcp');

    expect(built.name).toBe('mailoo-mcp');
    expect(built.version).toBe(main.version);
    expect(built.description).toBe(main.description);
    expect(built.keywords).toEqual(main.keywords);
    expect(built.dependencies).toEqual({ [main.name]: main.version });
  });

  it('should copy the publishing metadata from the main package', async () => {
    // repository is what publish-npm-aliases.sh reads to tell its own alias from another package.
    const main = await rootPackage();

    const built = await builtPackage('mailoo-mcp');

    // A field copied from the root by accident would run with the alias: its `scripts` include
    // `prepublishOnly` (a build) and `prepare` (a git hook install).
    expect(Object.keys(built).sort()).toEqual([
      'author',
      'bin',
      'bugs',
      'dependencies',
      'description',
      'engines',
      'files',
      'homepage',
      'keywords',
      'license',
      'name',
      'repository',
      'type',
      'version',
    ]);
    expect({
      license: built.license,
      author: built.author,
      repository: built.repository,
      homepage: built.homepage,
      bugs: built.bugs,
      engines: built.engines,
    }).toEqual({
      license: main.license,
      author: main.author,
      repository: main.repository,
      homepage: main.homepage,
      bugs: main.bugs,
      engines: main.engines,
    });
  });

  it('should be an ES module, because bin.js is an import', async () => {
    expect((await builtPackage('mailoo-mcp')).type).toBe('module');
  });

  it('should expose the alias name as the only bin and ship only the files it writes', async () => {
    await withBuilt('mailoo-mcp', async (dir) => {
      const built = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as AliasPackage;
      const shipped = ['COPYING', 'LICENSE', 'NOTICE', 'README.md', 'bin.js'];

      expect(built.bin).toEqual({ 'mailoo-mcp': 'bin.js' });
      expect([...built.files].sort()).toEqual(shipped);
      expect((await readdir(dir)).sort()).toEqual([...shipped, 'package.json']);
      expect((await stat(join(dir, 'bin.js'))).mode & 0o111).not.toBe(0);
    });
  });

  it('should ship the licence texts the main package ships', async () => {
    await withBuilt('mailoo-mcp', async (dir) => {
      for (const file of ['LICENSE', 'COPYING', 'NOTICE']) {
        expect(await readFile(join(dir, file), 'utf8')).toBe(
          await readFile(join(root, file), 'utf8'),
        );
      }
    });
  });

  it('should import the entry point the main package names as its bin', async () => {
    const main = await rootPackage();

    const bin = await withBuilt('mailoo-mcp', (dir) => readFile(join(dir, 'bin.js'), 'utf8'));

    expect(bin).toBe(`#!/usr/bin/env node\nimport '${main.name}/${main.bin.mailoo}';\n`);
  });

  it('should tell users to run the latest tag, not the bare name', async () => {
    // A bare name runs a project or global copy of the same name before it asks the registry.
    const readme = await withBuilt('mailoo-mcp', (dir) => readFile(join(dir, 'README.md'), 'utf8'));

    expect(readme).toContain('npx -y mailoo-mcp@latest');
    expect(readme).not.toMatch(/npx -y mailoo-mcp(?!@)/);
  });

  it('should write a README that names the alias, links the main package and the homepage', async () => {
    const main = await rootPackage();

    const readme = await withBuilt('mailoo-mcp', (dir) => readFile(join(dir, 'README.md'), 'utf8'));

    expect(readme).toBe(
      [
        '# mailoo-mcp',
        '',
        `\`mailoo-mcp\` is an alias for [\`${main.name}\`](https://www.npmjs.com/package/${main.name}), an email MCP server`,
        'for AI agents. It starts the same server and contains nothing else.',
        '',
        '```bash',
        'npx -y mailoo-mcp@latest',
        '```',
        '',
        `Setup for Claude Code, Claude Desktop, Cursor and other clients: ${main.homepage}`,
        '',
      ].join('\n'),
    );
  });

  it('should not claim the MCP registry name of the main package', async () => {
    const built = await builtPackage('mailoo-mcp');

    expect(built).not.toHaveProperty('mcpName');
  });

  it.each(['mailoo-mcp', 'mail.mcp', 'mail_mcp', 'mail2', '2mail', 'a'])(
    'should accept the name %j for the package and its only bin',
    async (name) => {
      const built = await builtPackage(name);
      expect(built.name).toBe(name);
      expect(built.bin).toEqual({ [name]: 'bin.js' });
    },
  );

  // The name becomes a directory under the publish script's scratch dir: a `/` must never get in.
  it.each([
    '@bitfloo/mail',
    'Mail-MCP',
    'mailMCP',
    '-mail',
    '.mail',
    '_mail',
    'mail mcp',
    'a/b',
    'a/../b',
    'mail@x',
    '',
  ])('should refuse the name %j and write nothing', async (name) => {
    const dir = await mkdtemp(join(tmpdir(), 'mailoo-alias-'));
    try {
      await expect(
        execFileAsync('bash', [join(root, 'scripts/build-npm-alias.sh'), name, dir], {
          env: { PATH: process.env.PATH },
        }),
      ).rejects.toThrow();
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('should say why it refuses a name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mailoo-alias-'));
    try {
      await expect(
        execFileAsync('bash', [join(root, 'scripts/build-npm-alias.sh'), 'Mail-MCP', dir], {
          env: { PATH: process.env.PATH },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('not an unscoped lowercase npm name: Mail-MCP'),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
