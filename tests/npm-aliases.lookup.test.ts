import {
  aliasNames,
  MULTI_ALIAS_NAMES,
  ownRepos,
  publishedPackages,
  rootPackage,
  runPublish,
} from './npm-aliases-fixtures.js';

describe('publish-npm-aliases.sh', () => {
  it.each([
    { where: 'a terminal', inActions: false },
    { where: 'the workflow', inActions: true },
  ])(
    'should publish nothing for a version that is already on npm, from $where',
    async ({ inActions }) => {
      // The names exist and belong to this repository, so only the skip keeps a re-run from
      // publishing the same version again.
      const main = await rootPackage();
      const names = await aliasNames();

      const run = await runPublish({
        inActions,
        published: names.map((name) => `${name}@${main.version}`),
        repos: await ownRepos(),
      });

      expect(run.code).toBe(0);
      expect(run.published).toEqual([]);
      expect(run.stdout).toBe(
        names.map((name) => `skip ${name}@${main.version}: already published\n`).join(''),
      );
    },
  );

  it('should warn and skip a name that is not on npm yet in the workflow, without failing the run', async () => {
    const run = await runPublish({ inActions: true });

    expect(run.code).toBe(0);
    expect(run.published).toEqual([]);
    expect(run.stdout).toContain('::warning::');
  });

  describe.each([
    { inActions: false, field: 'version' },
    { inActions: false, field: 'repository.url' },
    { inActions: true, field: 'version' },
    { inActions: true, field: 'repository.url' },
  ])('failed $field lookup (Actions: $inActions)', ({ inActions, field }) => {
    it.each(['403', '429', '500'])(
      'should report %s and publish only the next alias',
      async (code) => {
        const main = await rootPackage();
        const [broken, next] = MULTI_ALIAS_NAMES;
        const target = field === 'version' ? `${broken}@${main.version}` : broken;

        // Both aliases belong to this repo. A successful ownership lookup cannot undo a failed
        // version lookup, and a failed ownership lookup must not trigger local bootstrapping.
        const run = await runPublish({
          list: MULTI_ALIAS_NAMES,
          inActions,
          repos: await ownRepos(MULTI_ALIAS_NAMES),
          viewError: { [target]: code },
        });

        expect(run.code).toBe(1);
        expect(run.stdout).not.toContain('::warning::');
        expect(run.stderr).toContain(`could not look up ${target}`);
        expect(run.stderr).toContain(
          inActions ? `Error: ERR_PNPM_FETCH_${code}` : `npm error code E${code}`,
        );
        expect(publishedPackages(run)).toEqual([`${next}@${main.version}`]);
      },
    );
  });

  it('should go on to the next name after one that is already published', async () => {
    const main = await rootPackage();
    const [first, next] = MULTI_ALIAS_NAMES;

    const run = await runPublish({
      list: MULTI_ALIAS_NAMES,
      published: [`${first}@${main.version}`],
      repos: await ownRepos(MULTI_ALIAS_NAMES),
    });

    expect(run.code).toBe(0);
    expect(publishedPackages(run)).toEqual([`${next}@${main.version}`]);
  });

  it('should go on to the next name after one that is not on npm yet, in the workflow', async () => {
    // A release adds a new alias next to ones that exist: the absent name must not end the run.
    const main = await rootPackage();
    const [absent, next] = MULTI_ALIAS_NAMES;

    const run = await runPublish({
      list: MULTI_ALIAS_NAMES,
      inActions: true,
      npmJob: 'success',
      repos: { [next]: main.repository.url },
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`::warning::${absent} is not on npm yet`);
    expect(publishedPackages(run)).toEqual([`${next}@${main.version}`]);
  });

  it.each([false, true])(
    'should refuse a name that belongs to another repository and still publish the rest (Actions: %s)',
    async (inActions) => {
      const main = await rootPackage();
      const [taken, next] = MULTI_ALIAS_NAMES;

      const run = await runPublish({
        list: MULTI_ALIAS_NAMES,
        inActions,
        repos: {
          ...(await ownRepos(MULTI_ALIAS_NAMES)),
          [taken]: 'git+https://github.com/someone-else/other.git',
        },
      });

      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain(`TAKEN ${taken}`);
      expect(publishedPackages(run)).toEqual([`${next}@${main.version}`]);
    },
  );

  it('should refuse a package that has no repository field, which is never one of ours', async () => {
    const main = await rootPackage();
    const [taken] = await aliasNames();

    const run = await runPublish({ repos: { ...(await ownRepos()), [taken]: '' } });

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain(`TAKEN ${taken}`);
    expect(publishedPackages(run)).not.toContain(`${taken}@${main.version}`);
  });

  it('should refuse to run from a terminal at a version the main package does not have on npm', async () => {
    // An alias depends on exactly this version; published first, it would not install.
    const run = await runPublish({ mainOnNpm: false });

    expect(run.code).not.toBe(0);
    expect(run.published).toEqual([]);
    expect(run.stderr).toContain('is not on npm');
  });

  it.each([{ npmJob: 'success' }, { npmJob: undefined }])(
    'should not check the main version in the workflow when the npm job result is $npmJob, where npm answers 404 for a version just published',
    async ({ npmJob }) => {
      // Only `skipped` means nothing published the version in this run.
      const names = await aliasNames();

      const run = await runPublish({
        inActions: true,
        mainOnNpm: false,
        npmJob,
        repos: await ownRepos(),
      });

      expect(run.code).toBe(0);
      expect(run.published).toHaveLength(names.length);
    },
  );

  it('should check the main version in the workflow when the npm job was skipped', async () => {
    // Nothing published the version in that run, so a version npm lacks is a broken alias.
    const run = await runPublish({
      inActions: true,
      mainOnNpm: false,
      npmJob: 'skipped',
      repos: await ownRepos(),
    });

    expect(run.code).not.toBe(0);
    expect(run.published).toEqual([]);
    expect(run.stderr).toContain('is not on npm');
  });

  it('should publish in the workflow when the npm job was skipped and the main version is on npm', async () => {
    const names = await aliasNames();

    const run = await runPublish({ inActions: true, npmJob: 'skipped', repos: await ownRepos() });

    expect(run.code).toBe(0);
    expect(run.published).toHaveLength(names.length);
  });
});
