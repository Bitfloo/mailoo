import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { repoRoot as root } from './agents/agent-file.js';
import { requireTools } from './workflow-yaml.js';

requireTools(['bash', 'jq']);

export const execFileAsync = promisify(execFile);

export interface RootPackage {
  name: string;
  version: string;
  description: string;
  keywords: string[];
  license: string;
  author: unknown;
  repository: { url: string };
  homepage: string;
  bugs: unknown;
  engines: unknown;
  bin: Record<string, string>;
}

export async function rootPackage(): Promise<RootPackage> {
  return JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as RootPackage;
}

export async function aliasNames(): Promise<string[]> {
  const text = await readFile(join(root, 'scripts/npm-aliases.txt'), 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * Stands in for npm and pnpm. `view` answers from STUB_PUBLISHED ("name@version ...") and STUB_REPOS
 * ("name=url ...", an empty url is a package without a repository field). pnpm distinguishes a
 * missing version of an existing package from a missing package. `publish` records the package
 * and its flags, reads standard input like npm at an OTP prompt and fails for STUB_FAIL_PUBLISH.
 * For STUB_HANG_PUBLISH it writes its pid to "$STUB_LOG.pid" and waits at that prompt.
 */
const STUB_NPM = `#!/usr/bin/env bash
if [[ $0 != "$STUB_CLIENT" ]]; then
  echo "$0 $*" >> "$STUB_LOG.wrong-client"
  exit 1
fi
view_error() {
  if [[ \${0##*/} == pnpm ]]; then
    echo "Error: ERR_PNPM_\${2:-FETCH_$1}" >&2
  else
    echo "npm error code E$1" >&2
  fi
  exit 1
}
case "$1" in
  view)
    for entry in $STUB_VIEW_ERROR; do
      [[ \${entry%%=*} == "$2" ]] && view_error "\${entry#*=}"
    done
    if [[ $3 == version && " $STUB_PUBLISHED " == *" $2 "* ]]; then
      echo "\${2##*@}"
      exit 0
    fi
    for entry in $STUB_REPOS; do
      if [[ \${entry%%=*} == "\${2%@*}" ]]; then
        [[ $3 == version ]] && view_error 404 PACKAGE_NOT_FOUND
        # npm prints nothing, and exits 0, for a field a package that exists does not have.
        [[ $3 == repository.url ]] && echo "\${entry#*=}"
        exit 0
      fi
    done
    view_error 404
    ;;
  publish)
    name=$(jq -r .name package.json)
    echo "publish $name@$(jq -r .version package.json) \${*:2}" >> "$STUB_LOG"
    pwd -P >> "$STUB_LOG.cwd"
    if [[ " $STUB_HANG_PUBLISH " == *" $name "* ]]; then
      echo $$ > "$STUB_LOG.pid"
      exec sleep "$STUB_HANG_SECONDS"
    fi
    cat > /dev/null
    [[ " $STUB_FAIL_PUBLISH " == *" $name "* ]] && exit 1
    ;;
esac
exit 0
`;

/** Long enough for the test to signal the stub; short enough that a stray one ends by itself. */
const STUB_HANG_SECONDS = 5;

interface PublishRun {
  code: number;
  stdout: string;
  stderr: string;
  published: string[];
  leftovers: string[];
  /** Where each publish ran, and the real path of the temp directory the run was given. */
  builtIn: string[];
  tempRoot: string;
}

interface PublishSetup {
  args?: string[];
  inActions?: boolean;
  releasePnpm?: 'missing' | 'relative' | 'non-executable';
  /** Versions npm already has, as "name@version". The main package's own version is always there. */
  published?: string[];
  mainOnNpm?: boolean;
  repos?: Record<string, string>;
  failPublish?: string[];
  /** Names whose publish waits for a signal instead of finishing. */
  hangPublish?: string[];
  /** How long such a publish waits when nothing signals it. */
  hangSeconds?: number;
  /** Run without TMPDIR in the environment. */
  noTmpdir?: boolean;
  /** HTTP status by exact view target (name or name@version). */
  viewError?: Record<string, string>;
  /** What the workflow's `needs.npm.result` is; unset outside the workflow. */
  npmJob?: string;
  /** Names to read instead of scripts/npm-aliases.txt, in a copy of the scripts. */
  list?: string[];
  /** Leave the last line of `list` without its newline. */
  unterminated?: boolean;
  /** A root file left out of the copy that `list` makes, so the build fails once it is under way. */
  omit?: string;
}

export function failureOf(
  error: unknown,
): Omit<PublishRun, 'published' | 'leftovers' | 'builtIn' | 'tempRoot'> {
  const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
  return { code, stdout, stderr };
}

export async function lines(file: string): Promise<string[]> {
  return readFile(file, 'utf8').then(
    (text) => text.split('\n').filter(Boolean),
    () => [],
  );
}

/** A copy of the scripts and the files they read, with `list` as the alias list. */
async function copyWithList(
  into: string,
  setup: PublishSetup & { list: string[] },
): Promise<string> {
  await cp(join(root, 'scripts'), join(into, 'scripts'), { recursive: true });
  for (const file of ['package.json', 'LICENSE', 'COPYING', 'NOTICE']) {
    if (file !== setup.omit) {
      await cp(join(root, file), join(into, file));
    }
  }
  await writeFile(
    join(into, 'scripts/npm-aliases.txt'),
    setup.list.join('\n') + (setup.unterminated ? '' : '\n'),
  );
  return join(into, 'scripts/publish-npm-aliases.sh');
}

interface StubbedNpm {
  script: string;
  env: Record<string, string>;
  log: string;
  /** What the script sees as its temp directory. */
  scratch: string;
}

/** Keep both clients on PATH stubbed even when the script picks the wrong one. */
async function stubClients(dir: string, mode: PublishSetup['releasePnpm']): Promise<string> {
  const pnpm = join(dir, 'release tools', 'pnpm');
  await mkdir(join(dir, 'release tools'));
  for (const cli of [join(dir, 'npm'), join(dir, 'pnpm'), pnpm]) {
    const permissions = cli === pnpm && mode === 'non-executable' ? 0o644 : 0o755;
    await writeFile(cli, STUB_NPM, { mode: permissions });
  }
  return pnpm;
}

export async function withStubbedNpm<T>(
  setup: PublishSetup,
  use: (stub: StubbedNpm) => Promise<T>,
): Promise<T> {
  const main = await rootPackage();
  const dir = await mkdtemp(join(tmpdir(), 'mailoo-stub-npm-'));
  const log = join(dir, 'publishes.log');
  // A space in both paths: an unquoted expansion in the scripts would split them.
  const scratch = join(dir, 'tmp dir');
  try {
    await mkdir(scratch);
    const pnpm = await stubClients(dir, setup.releasePnpm);
    const script = setup.list
      ? await copyWithList(join(dir, 'copy dir'), { ...setup, list: setup.list })
      : join(root, 'scripts/publish-npm-aliases.sh');
    const published = [
      ...(setup.published ?? []),
      ...(setup.mainOnNpm === false ? [] : [`${main.name}@${main.version}`]),
    ];
    const releasePnpm = setup.releasePnpm === 'relative' ? 'pnpm' : pnpm;
    const env = {
      PATH: `${dir}:${process.env.PATH}`,
      HOME: dir,
      npm_config_offline: 'true',
      STUB_CLIENT: setup.inActions ? pnpm : join(dir, 'npm'),
      ...(setup.inActions && setup.releasePnpm !== 'missing' ? { RELEASE_PNPM: releasePnpm } : {}),
      ...(setup.noTmpdir ? {} : { TMPDIR: scratch }),
      STUB_LOG: log,
      STUB_PUBLISHED: published.join(' '),
      STUB_FAIL_PUBLISH: (setup.failPublish ?? []).join(' '),
      STUB_HANG_PUBLISH: (setup.hangPublish ?? []).join(' '),
      STUB_HANG_SECONDS: String(setup.hangSeconds ?? STUB_HANG_SECONDS),
      STUB_VIEW_ERROR: Object.entries(setup.viewError ?? {})
        .map(([name, code]) => `${name}=${code}`)
        .join(' '),
      STUB_REPOS: Object.entries(setup.repos ?? {})
        .map(([name, url]) => `${name}=${url}`)
        .join(' '),
      ...(setup.inActions ? { GITHUB_ACTIONS: 'true' } : {}),
      ...(setup.npmJob ? { NPM_JOB_RESULT: setup.npmJob } : {}),
    };
    const result = await use({ script, env, log, scratch });
    // A failed lookup can be swallowed by the script. Catch wrong clients even on those paths.
    expect(await lines(`${log}.wrong-client`)).toEqual([]);
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runPublish(setup: PublishSetup = {}): Promise<PublishRun> {
  return withStubbedNpm(setup, async ({ script, env, log, scratch }) => {
    // The relative pnpm exists and is executable here, but the alias is published from another cwd.
    const pending = execFileAsync('bash', [script, ...(setup.args ?? [])], { env, cwd: env.HOME });
    // A terminal is not what a test run has; end-of-input is the nearest thing that lets npm's
    // read return.
    pending.child.stdin?.end();
    const run = await pending.then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      failureOf,
    );
    return {
      ...run,
      published: await lines(log),
      leftovers: await readdir(scratch),
      builtIn: await lines(`${log}.cwd`),
      tempRoot: await realpath(scratch),
    };
  });
}

/** The names, as `name@version`, of the publishes a run logged. */
export function publishedPackages(run: PublishRun): string[] {
  return run.published.map((line) => line.split(' ')[1]);
}

/** Every alias name mapped to the main package's repository, as npm reports a package of ours. */
export async function ownRepos(names?: string[]): Promise<Record<string, string>> {
  const main = await rootPackage();
  return Object.fromEntries(
    (names ?? (await aliasNames())).map((name) => [name, main.repository.url]),
  );
}

// Continuation must exercise another publish even when the live roster contains only one alias.
export const MULTI_ALIAS_NAMES = ['fixture-first', 'fixture-next'];
