import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { registerDriver } from '../launch/registry.js';
import { runTests } from './run.js';
import type { Reporter, RunBeginInfo, RunConfig, TestCaseInfo } from './types.js';

/** Test files import core from its sources, as a user's files import `prismtest`. */
const CORE = new URL('../index.ts', import.meta.url).href;

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), content);
  }
}

/**
 * Prints, per test, the project the test and its worker fixture saw and the
 * launch defaults the worker applied, as one JSON line the tests parse.
 */
const sharedFile = `
import { getLaunchDefaults, test } from '${CORE}';

const it = test.extend({
  workerProject: [
    async (_, use, workerInfo) => {
      await use(workerInfo.project ?? null);
    },
    { scope: 'worker' },
  ],
});

it('reports what it runs with', async ({ workerProject }, testInfo) => {
  console.log('SEEN ' + JSON.stringify({
    project: testInfo.project ?? null,
    workerProject,
    use: getLaunchDefaults(),
  }));
});
`;

describe('runTests with projects (runner.md §5.3)', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-projects-'));
    await writeFiles(dir, {
      'shared.test.mjs': sharedFile,
      'web/only.web.test.mjs': `import { test } from '${CORE}';\ntest('web only', () => {});\n`,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  interface Seen {
    readonly project: string | null;
    readonly workerProject: string | null;
    readonly use: Record<string, unknown>;
  }

  async function run(
    config: RunConfig,
  ): Promise<{ result: Awaited<ReturnType<typeof runTests>>; seen: Seen[]; events: string[] }> {
    const seen: Seen[] = [];
    const events: string[] = [];
    const recorder: Reporter = {
      onBegin: (info: RunBeginInfo) =>
        void events.push(`begin ${JSON.stringify(info.projects ?? null)}`),
      onTestBegin: (test: TestCaseInfo) => void events.push(`testBegin ${test.id}`),
      onOutput: (output) => {
        for (const line of output.text.split('\n')) {
          if (line.startsWith('SEEN ')) seen.push(JSON.parse(line.slice(5)) as Seen);
        }
      },
    };
    const result = await runTests({
      testDir: dir,
      workers: 2,
      forbidOnly: false,
      ...config,
      reporters: [recorder],
    });
    return { result, seen, events };
  }

  it('runs the same file once per project, each with its own use laid over the run use', async () => {
    const { result, seen, events } = await run({
      testMatch: 'shared.test.mjs',
      use: { headless: true, baseUrl: 'http://run.test' },
      projects: [
        { name: 'desktop', use: { baseUrl: 'http://desktop.test' } },
        { name: 'headed', use: { headless: false } },
      ],
    });
    expect(result.status).toBe('passed');
    expect(result.projects).toEqual(['desktop', 'headed']);
    expect(events[0]).toBe('begin ["desktop","headed"]');
    expect(result.files.map((f) => f.slice(dir.length + 1))).toEqual(['shared.test.mjs']);
    expect(result.tests.map((t) => [t.id, t.project, t.outcome])).toEqual([
      ['shared.test.mjs#0@desktop', 'desktop', 'passed'],
      ['shared.test.mjs#0@headed', 'headed', 'passed'],
    ]);
    const byProject = Object.fromEntries(seen.map((s) => [s.project, s]));
    expect(byProject['desktop']?.use).toMatchObject({
      headless: true,
      baseUrl: 'http://desktop.test',
    });
    expect(byProject['headed']?.use).toMatchObject({ headless: false, baseUrl: 'http://run.test' });
    // Workers run one project each, so worker fixtures never cross projects.
    for (const s of seen) expect(s.workerProject).toBe(s.project);
    expect(new Set(result.tests.map((t) => t.attempts[0]?.workerIndex)).size).toBe(2);
  }, 60_000);

  it('runs only the files of a project testMatch, and the run testMatch elsewhere', async () => {
    const { result } = await run({
      testMatch: '**/*.test.mjs',
      projects: [{ name: 'all' }, { name: 'web', testMatch: 'web/**/*.web.test.mjs' }],
    });
    expect(result.status).toBe('passed');
    expect(result.tests.map((t) => t.id)).toEqual([
      'shared.test.mjs#0@all',
      'web/only.web.test.mjs#0@all',
      'web/only.web.test.mjs#0@web',
    ]);
    // Each file once, though two projects ran web/only.web.test.mjs.
    expect(result.files.map((f) => f.slice(dir.length + 1).replace(/\\/g, '/'))).toEqual([
      'shared.test.mjs',
      'web/only.web.test.mjs',
    ]);
  }, 60_000);

  it('runs only the projects of projectFilter, in config order', async () => {
    const { result } = await run({
      testMatch: 'shared.test.mjs',
      projects: [{ name: 'chromium' }, { name: 'firefox' }, { name: 'webkit' }],
      projectFilter: ['webkit', 'chromium', 'webkit'],
    });
    expect(result.projects).toEqual(['chromium', 'webkit']);
    expect(result.tests.map((t) => t.project)).toEqual(['chromium', 'webkit']);
  }, 60_000);

  it('splits (project, file) pairs between shards', async () => {
    const config: RunConfig = {
      testMatch: '**/*.test.mjs',
      projects: [{ name: 'a' }, { name: 'b' }],
    };
    const ids = async (current: number) =>
      (await run({ ...config, shard: { current, total: 2 } })).result.tests.map((t) => t.id);
    // Pairs in order: a/shared, a/web, b/shared, b/web; shard i takes every other one.
    expect(await ids(1)).toEqual(['shared.test.mjs#0@a', 'shared.test.mjs#0@b']);
    expect(await ids(2)).toEqual(['web/only.web.test.mjs#0@a', 'web/only.web.test.mjs#0@b']);
  }, 60_000);

  it('fails the run for a project whose testMatch finds nothing, and still runs the others', async () => {
    const { result } = await run({
      testMatch: 'shared.test.mjs',
      projects: [{ name: 'ok' }, { name: 'typo', testMatch: '**/*.tset.mjs' }],
    });
    expect(result.status).toBe('failed');
    expect(result.tests.map((t) => t.id)).toEqual(['shared.test.mjs#0@ok']);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.project).toBe('typo');
    expect(result.errors[0]?.error.message).toBe(
      `Project "typo" has no test files: nothing in ${dir} matches **/*.tset.mjs (ignoring **/node_modules/**). Check the project's testMatch, or select the other projects with --project.`,
    );
  }, 60_000);

  it('names every selected project and its patterns when none has a file', async () => {
    const { result } = await run({
      projects: [
        { name: 'a', testMatch: '**/*.none.mjs' },
        { name: 'b', testMatch: ['x/**', 'y/**'] },
      ],
    });
    expect(result.errors.map((e) => e.error.message)).toEqual([
      `No test files found in ${dir} for the selected projects: "a" matching **/*.none.mjs; "b" matching x/**, y/** (ignoring **/node_modules/**). Check testDir and each project's testMatch.`,
    ]);
  });

  it('keeps run errors of a project tagged with it', async () => {
    await writeFiles(dir, { 'broken/x.test.mjs': 'this is not javascript' });
    try {
      const { result } = await run({
        testMatch: 'broken/*.test.mjs',
        projects: [{ name: 'one' }],
      });
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatchObject({ project: 'one', relativeFile: 'broken/x.test.mjs' });
    } finally {
      await rm(join(dir, 'broken'), { recursive: true, force: true });
    }
  }, 60_000);

  it.each<[string, RunConfig, string]>([
    ['an empty list', { projects: [] }, 'runTests() option "projects" must be a non-empty array'],
    [
      'a project that is not an object',
      { projects: ['chromium' as never] },
      'runTests() option "projects[0]" must be an object { name, use?, testMatch? }, but got chromium.',
    ],
    [
      'a projectFilter that is not a list of names',
      { projects: [{ name: 'a' }], projectFilter: 'a' as never },
      'runTests() option "projectFilter" must be an array of project names, for example ["chromium"].',
    ],
    [
      'a missing name',
      { projects: [{ name: '' }] },
      'runTests() option "projects[0].name" must be a non-empty string, but got "".',
    ],
    [
      'two projects with one name',
      { projects: [{ name: 'a' }, { name: 'a' }] },
      'runTests() option "projects" has two projects named "a". Project names must be unique',
    ],
    [
      'an unknown key, with the closest one',
      { projects: [{ name: 'a', testmatch: 'x' } as never] },
      'runTests() option "projects[0]" has the unknown key "testmatch". Did you mean "testMatch"? A project has name, use, testMatch.',
    ],
    [
      'a testMatch that is not a glob',
      { projects: [{ name: 'a', testMatch: [''] }] },
      'runTests() option "projects[0].testMatch" (project "a") must be a glob or an array of globs',
    ],
    [
      'invalid launch options in a project use',
      { projects: [{ name: 'phone', use: { headless: 'yes' } as never }] },
      'projects["phone"].use.headless must be true or false, but got "yes".',
    ],
    [
      'an unknown project in projectFilter, with the closest name',
      { projects: [{ name: 'chromium' }, { name: 'firefox' }], projectFilter: ['chromuim'] },
      'Unknown project "chromuim". Did you mean "chromium"? Projects: chromium, firefox.',
    ],
    [
      'projectFilter without projects',
      { projectFilter: ['chromium'] },
      'runTests() option "projectFilter" selects "chromium", but the run defines no projects.',
    ],
  ])('rejects %s before starting a worker', async (_name, config, message) => {
    await expect(runTests({ testDir: dir, ...config })).rejects.toMatchObject({
      code: 'invalid-request',
      message: expect.stringContaining(message) as string,
    });
  });

  it('checks each project use, merged with the run use, against its driver options schema', async () => {
    const restore = registerDriver('schema-web', {
      name: '@acme/schema-web',
      platforms: ['web'],
      options: { executablePath: 'string' },
      launch: () => Promise.reject(new Error('the host never launches')),
    });
    try {
      // The project's own key.
      await expect(
        runTests({
          testDir: dir,
          projects: [
            { name: 'ok', use: { platform: 'schema-web' } },
            { name: 'typo', use: { platform: 'schema-web', headles: true } },
          ],
        }),
      ).rejects.toThrow(
        'projects["typo"].use.headles is not an option of platform "schema-web" (@acme/schema-web). Did you mean "headless"?',
      );
      // A run use key that the project's platform checks.
      await expect(
        runTests({
          testDir: dir,
          use: { executablePath: 1 },
          projects: [{ name: 'web', use: { platform: 'schema-web' } }],
        }),
      ).rejects.toThrow(
        'projects["web"].use.executablePath must be a string, but got a whole number.',
      );
      // Unselected projects are not checked.
      const { result } = await run({
        testMatch: 'shared.test.mjs',
        projects: [
          { name: 'ok', use: { platform: 'schema-web' } },
          { name: 'typo', use: { platform: 'schema-web', headles: true } },
        ],
        projectFilter: ['ok'],
        // The test file never launches, so the unknown platform is never resolved in the worker.
      });
      expect(result.tests.map((t) => t.project)).toEqual(['ok']);
    } finally {
      restore();
    }
  }, 60_000);
});
