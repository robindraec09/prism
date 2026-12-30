/**
 * Runner projects (runner.md §5.3): checks `RunConfig.projects` and
 * `projectFilter` and turns them into the plans `runTests` runs.
 */
import { PrismError } from '../driver/errors.js';
import { checkLaunchConfig } from '../launch/launch.js';
import { checkLaunchOptions, type LaunchConfig } from '../launch/options.js';
import { closestName } from '../launch/schema.js';
import type { Project, RunConfig } from './types.js';

/** One project as `runTests` runs it. Without projects there is one plan without a name. */
export interface ProjectPlan {
  /** Position in `RunConfig.projects`; 0 for the implicit project. */
  readonly index: number;
  /** Absent for the implicit project of a run without projects. */
  readonly name?: string;
  /** `RunConfig.use` with the project's `use` laid over it. */
  readonly use?: LaunchConfig;
  readonly testMatch?: string | readonly string[];
}

const PROJECT_KEYS = ['name', 'use', 'testMatch'] as const;

function invalid(message: string, param: string): PrismError {
  return new PrismError({ code: 'invalid-request', message, details: { param } });
}

function didYouMean(input: string, known: readonly string[]): string {
  const close = closestName(input, known);
  return close === undefined ? '' : ` Did you mean "${close}"?`;
}

function isGlobs(value: unknown): boolean {
  return (
    (typeof value === 'string' && value !== '') ||
    (Array.isArray(value) && value.every((g) => typeof g === 'string' && g !== ''))
  );
}

/** Checks the shape of `projects` (no driver lookups); returns them. */
function checkProjectList(projects: unknown): readonly Project[] {
  if (!Array.isArray(projects) || projects.length === 0) {
    throw invalid(
      `runTests() option "projects" must be a non-empty array of projects, but got ${Array.isArray(projects) ? 'an empty array' : typeof projects}. ` +
        "For example projects: [{ name: 'chromium', use: { platform: 'web' } }], or leave projects out.",
      'projects',
    );
  }
  const seen = new Set<string>();
  projects.forEach((project: unknown, i) => {
    const at = `projects[${i}]`;
    if (typeof project !== 'object' || project === null || Array.isArray(project)) {
      throw invalid(
        `runTests() option "${at}" must be an object { name, use?, testMatch? }, but got ${Array.isArray(project) ? 'an array' : String(project)}.`,
        at,
      );
    }
    for (const key of Object.keys(project)) {
      if (!(PROJECT_KEYS as readonly string[]).includes(key)) {
        throw invalid(
          `runTests() option "${at}" has the unknown key "${key}".${didYouMean(key, PROJECT_KEYS)} A project has ${PROJECT_KEYS.join(', ')}.`,
          `${at}.${key}`,
        );
      }
    }
    const { name, testMatch } = project as Partial<Record<(typeof PROJECT_KEYS)[number], unknown>>;
    if (typeof name !== 'string' || name.trim() === '') {
      throw invalid(
        `runTests() option "${at}.name" must be a non-empty string, but got ${typeof name === 'string' ? JSON.stringify(name) : String(name)}. For example name: 'chromium'.`,
        `${at}.name`,
      );
    }
    if (seen.has(name)) {
      throw invalid(
        `runTests() option "projects" has two projects named "${name}". Project names must be unique, because reports and --project tell projects apart by name.`,
        `${at}.name`,
      );
    }
    seen.add(name);
    if (testMatch !== undefined && !isGlobs(testMatch)) {
      throw invalid(
        `runTests() option "${at}.testMatch" (project "${name}") must be a glob or an array of globs, for example '**/*.web.test.ts'.`,
        `${at}.testMatch`,
      );
    }
  });
  return projects as readonly Project[];
}

/**
 * Checks `projectFilter` against the project names; returns the names as a set.
 * Throws `invalid-request` naming an unknown project and the closest one.
 */
function checkProjectFilter(filter: unknown, names: readonly string[] | undefined): Set<string> {
  if (!Array.isArray(filter) || filter.some((f) => typeof f !== 'string' || f === '')) {
    throw invalid(
      'runTests() option "projectFilter" must be an array of project names, for example ["chromium"].',
      'projectFilter',
    );
  }
  if (names === undefined) {
    throw invalid(
      `runTests() option "projectFilter" selects ${filter.map((f: string) => `"${f}"`).join(', ')}, but the run defines no projects. ` +
        "Add projects, for example projects: [{ name: 'chromium', use: { platform: 'web' } }], or drop the filter.",
      'projectFilter',
    );
  }
  for (const wanted of filter as string[]) {
    if (!names.includes(wanted)) {
      throw invalid(
        `Unknown project "${wanted}".${didYouMean(wanted, names)} Projects: ${names.join(', ')}.`,
        'projectFilter',
      );
    }
  }
  return new Set(filter as string[]);
}

/**
 * The projects to run, in config order, each with its `use` merged over
 * `config.use` and checked (plain data, then the driver's option schema, as
 * for `use` itself; launch.md §9.4). Without `projects`, one unnamed plan
 * with `config.use`. Throws `invalid-request` for invalid projects and
 * unknown names in `projectFilter`.
 */
export async function planProjects(config: RunConfig): Promise<ProjectPlan[]> {
  if (config.projects === undefined) {
    if (config.projectFilter !== undefined) checkProjectFilter(config.projectFilter, undefined);
    return [
      {
        index: 0,
        ...(config.use === undefined ? {} : { use: config.use }),
        ...(config.testMatch === undefined ? {} : { testMatch: config.testMatch }),
      },
    ];
  }
  const projects = checkProjectList(config.projects);
  const selected =
    config.projectFilter === undefined
      ? undefined
      : checkProjectFilter(
          config.projectFilter,
          projects.map((p) => p.name),
        );
  const plans: ProjectPlan[] = [];
  for (const [index, project] of projects.entries()) {
    if (selected !== undefined && !selected.has(project.name)) continue;
    const label = `projects[${JSON.stringify(project.name)}].use`;
    if (project.use !== undefined) checkLaunchOptions(project.use, label, true);
    const use =
      config.use === undefined && project.use === undefined
        ? undefined
        : { ...config.use, ...project.use };
    if (use !== undefined && project.use !== undefined) {
      checkLaunchOptions(use, label, true);
      await checkLaunchConfig(use, label);
    }
    const testMatch = project.testMatch ?? config.testMatch;
    plans.push({
      index,
      name: project.name,
      ...(use === undefined ? {} : { use }),
      ...(testMatch === undefined ? {} : { testMatch }),
    });
  }
  return plans;
}
