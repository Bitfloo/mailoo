import { readdir, readFile, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import {
  aliasNames,
  execFileAsync,
  failureOf,
  lines,
  MULTI_ALIAS_NAMES,
  ownRepos,
  publishedPackages,
  rootPackage,
  runPublish,
  withStubbedNpm,
} from './npm-aliases-fixtures.js';
import { jobSteps, releaseYml } from './workflow-yaml.js';

const POLL_INTERVAL_MS = 20;
const POLL_ATTEMPTS = 150;

/** The file appears when the stub's publish starts; a test cannot otherwise know that moment. */
async function waitForFile(file: string): Promise<string> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const text = (await readFile(file, 'utf8').catch(() => '')).trim();
    if (text !== '') {
      return text;
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(`${file} did not appear`);
}

describe('publish-npm-aliases.sh', () => {
  it('should publish every alias at the main version, confirmed in the browser, from a terminal', async () => {
    const main = await rootPackage();
    const names = await aliasNames();

    const run = await runPublish();

    expect(run.code).toBe(0);
    expect(run.published).toEqual(
      names.map((name) => `publish ${name}@${main.version} --access public --auth-type=web`),
    );
    // npm's answers to the lookups stay out of the maintainer's terminal.
    expect(run.stdout).toBe(names.map((name) => `publish ${name}@${main.version}\n`).join(''));
    expect(run.stderr).toBe('');
  });

  it('should build and publish inside the temp directory it was given', async () => {
    // The leftover checks look only in that directory; one that is ignored would pass vacuously.
    const run = await runPublish();

    expect(run.builtIn.length).toBeGreaterThan(0);
    for (const dir of run.builtIn) {
      expect(dir.startsWith(`${run.tempRoot}/`)).toBe(true);
    }
  });

  it('should fall back to /tmp when TMPDIR is not set', async () => {
    const names = await aliasNames();

    const run = await runPublish({ noTmpdir: true });

    expect(run.code).toBe(0);
    expect(run.builtIn).toHaveLength(names.length);
    for (const dir of run.builtIn) {
      expect(dir.startsWith(`${await realpath('/tmp')}/mailoo-alias.`)).toBe(true);
    }
  });

  it.each([
    { args: [], flags: '--access public --provenance --ignore-scripts' },
    { args: ['--dry-run'], flags: '--access public --dry-run --provenance --ignore-scripts' },
  ])(
    'should use the release pnpm for workflow lookups and publishing with $flags',
    async ({ args, flags }) => {
      const main = await rootPackage();
      const names = await aliasNames();

      const run = await runPublish({ args, inActions: true, repos: await ownRepos() });

      expect(run.code).toBe(0);
      expect(run.published).toEqual(
        names.map((name) => `publish ${name}@${main.version} ${flags}`),
      );
    },
  );

  it.each(['missing', 'relative', 'non-executable'] as const)(
    'should reject a %s RELEASE_PNPM in the workflow before consulting PATH',
    async (releasePnpm) => {
      const run = await runPublish({ inActions: true, releasePnpm, repos: await ownRepos() });

      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('RELEASE_PNPM');
      expect(run.published).toEqual([]);
    },
  );

  it('should leave standard input to npm, which asks for the one-time password there', async () => {
    // The stub's publish reads standard input to the end, as npm does at the prompt. A loop that
    // read the alias list from there would hand npm the list and leave the names after the first
    // unpublished.
    const main = await rootPackage();

    const run = await runPublish({ list: MULTI_ALIAS_NAMES });

    expect(publishedPackages(run)).toEqual(
      MULTI_ALIAS_NAMES.map((name) => `${name}@${main.version}`),
    );
  });

  it('should skip blank lines and comments in the list', async () => {
    const main = await rootPackage();
    const [name] = await aliasNames();

    const run = await runPublish({ list: ['# a comment', '', name] });

    expect(run.code).toBe(0);
    expect(publishedPackages(run)).toEqual([`${name}@${main.version}`]);
  });

  it('should read the last name when the list does not end in a newline', async () => {
    const main = await rootPackage();
    const [name] = await aliasNames();

    const run = await runPublish({ list: [name], unterminated: true });

    expect(run.code).toBe(0);
    expect(publishedPackages(run)).toEqual([`${name}@${main.version}`]);
  });

  it('should fail the run when a publish fails and still try the other names', async () => {
    const main = await rootPackage();

    const run = await runPublish({
      list: MULTI_ALIAS_NAMES,
      failPublish: [MULTI_ALIAS_NAMES[0]],
    });

    expect(run.code).not.toBe(0);
    expect(publishedPackages(run)).toEqual(
      MULTI_ALIAS_NAMES.map((name) => `${name}@${main.version}`),
    );
    expect(run.leftovers).toEqual([]);
  });

  it('should remove the directory it builds each alias in', async () => {
    const run = await runPublish();

    expect(run.published.length).toBeGreaterThan(0);
    expect(run.leftovers).toEqual([]);
  });

  it('should publish nothing for an alias whose build fails once it is under way', async () => {
    // The build writes package.json before it needs NOTICE: a half-built package must not go out.
    const [name] = await aliasNames();

    const run = await runPublish({ list: [name], omit: 'NOTICE' });

    expect(run.code).not.toBe(0);
    expect(run.published).toEqual([]);
    expect(run.leftovers).toEqual([]);
  });

  it('should refuse a list line with surrounding whitespace instead of trimming it', async () => {
    const [name] = await aliasNames();

    const run = await runPublish({ list: [` ${name}`] });

    expect(run.code).not.toBe(0);
    expect(run.published).toEqual([]);
  });

  // Ctrl-C in a terminal reaches the script and the npm under it; a kill from outside may reach only
  // the script, which then acts once npm returns (here after `hangSeconds`).
  const interrupts: {
    signal: NodeJS.Signals;
    code: number;
    reachesNpm: boolean;
    hangSeconds?: number;
  }[] = [
    { signal: 'SIGINT', code: 130, reachesNpm: true },
    { signal: 'SIGTERM', code: 143, reachesNpm: true },
    { signal: 'SIGINT', code: 130, reachesNpm: false, hangSeconds: 1 },
    { signal: 'SIGTERM', code: 143, reachesNpm: false, hangSeconds: 1 },
  ];

  it.each(interrupts)(
    'should stop and remove what it built on $signal at the publish prompt (reaching npm: $reachesNpm)',
    async ({ signal, code, reachesNpm, hangSeconds }) => {
      // Continuing to the next name after it would ask for another one-time password.
      const [name] = await aliasNames();

      await withStubbedNpm(
        { hangPublish: [name], hangSeconds },
        async ({ script, env, log, scratch }) => {
          const pending = execFileAsync('bash', [script], { env });
          pending.child.stdin?.end();
          const npmPid = Number(await waitForFile(`${log}.pid`));
          const scriptPid = pending.child.pid;
          if (scriptPid === undefined) {
            throw new Error('the script did not start');
          }
          // The script first: bash holds the signal until the command it waits for ends.
          process.kill(scriptPid, signal);
          if (reachesNpm) {
            process.kill(npmPid, signal);
          }

          const run = await pending.then(
            ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
            failureOf,
          );

          expect(run.code).toBe(code);
          expect(await lines(log)).toHaveLength(1);
          expect(await readdir(scratch)).toEqual([]);
        },
      );
    },
  );

  it('should fail the run for an alias that does not build, clean up after it and publish the rest', async () => {
    const main = await rootPackage();
    const [name] = await aliasNames();

    const run = await runPublish({ list: ['Bad Name', name] });

    expect(run.code).not.toBe(0);
    expect(run.published).toEqual([
      `publish ${name}@${main.version} --access public --auth-type=web`,
    ]);
    expect(run.leftovers).toEqual([]);
  });

  it.each([['--dryrun'], ['--dry-run', '--dry-run'], ['x', '--dry-run']])(
    'should refuse the arguments %j instead of publishing for real',
    async (...args) => {
      const run = await runPublish({ args });

      expect(run.code).toBe(2);
      expect(run.published).toEqual([]);
      expect(run.stderr).toContain('usage:');
    },
  );

  it('should keep browser confirmation and pass --dry-run on to npm locally', async () => {
    const main = await rootPackage();
    const names = await aliasNames();
    const run = await runPublish({ args: ['--dry-run'] });

    expect(run.code).toBe(0);
    expect(run.published).toEqual(
      names.map(
        (name) => `publish ${name}@${main.version} --access public --dry-run --auth-type=web`,
      ),
    );
  });
});

describe('release.yml aliases job', () => {
  it('should hand the npm job result to the step that runs the publish script', () => {
    // The script reads it from its environment; on any other step it would never see it.
    const step = jobSteps(releaseYml).aliases.find((candidate) =>
      candidate.run?.includes('publish-npm-aliases.sh'),
    );

    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, not a template
    expect(step?.env).toEqual({ NPM_JOB_RESULT: '${{ needs.npm.result }}' });
  });
});
