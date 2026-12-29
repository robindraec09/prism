// xcodebuild runs only on macOS, so its paths are POSIX paths whatever OS builds the arguments.
import { posix } from 'node:path';

const { join } = posix;

/** Xcode project generated from `packages/ios-runner/project.yml`. */
export const RUNNER_PROJECT = 'PrismRunner.xcodeproj';
export const RUNNER_SCHEME = 'PrismRunner';
/** The test method that serves the protocol. */
export const RUNNER_TEST = 'PrismRunner/PrismRunnerTests/testRunAgent';
/** Bundle ID of the XCTest runner app Xcode generates for the UI test target. */
export const RUNNER_APP_ID = 'io.prismtest.runner.xctrunner';
/** Bundle ID of the fixture app (the UI test target's target app). */
export const FIXTURE_APP_ID = 'io.prismtest.fixture';

export interface RunnerBuildOptions {
  /** `packages/ios-runner`. */
  projectDir: string;
  /** Defaults to `<projectDir>/build/DerivedData`. */
  derivedDataPath?: string;
}

function derivedData(o: RunnerBuildOptions): string {
  return o.derivedDataPath ?? join(o.projectDir, 'build', 'DerivedData');
}

/**
 * `xcodebuild build-for-testing` for any iOS simulator. Simulator builds are ad-hoc signed by the
 * project settings, so no certificate or team is needed.
 *
 * @example
 * ```ts
 * spawn('xcodebuild', buildForTestingArgs({ projectDir: 'packages/ios-runner' }));
 * ```
 */
export function buildForTestingArgs(o: RunnerBuildOptions): string[] {
  return [
    'build-for-testing',
    '-project',
    join(o.projectDir, RUNNER_PROJECT),
    '-scheme',
    RUNNER_SCHEME,
    '-destination',
    'generic/platform=iOS Simulator',
    '-derivedDataPath',
    derivedData(o),
  ];
}

/**
 * `xcodebuild test-without-building` that runs only the runner's serving test on one simulator.
 * The port and token travel in the environment (see {@link runnerEnv}), never in arguments.
 *
 * @example
 * ```ts
 * spawn('xcodebuild', testWithoutBuildingArgs({ projectDir, udid }), { env: runnerEnv({ port, token }) });
 * ```
 */
export function testWithoutBuildingArgs(o: RunnerBuildOptions & { udid: string }): string[] {
  return [
    'test-without-building',
    '-project',
    join(o.projectDir, RUNNER_PROJECT),
    '-scheme',
    RUNNER_SCHEME,
    '-destination',
    `id=${o.udid}`,
    '-derivedDataPath',
    derivedData(o),
    `-only-testing:${RUNNER_TEST}`,
    '-test-timeouts-enabled',
    'NO',
    '-parallel-testing-enabled',
    'NO',
  ];
}

export interface RunnerEnvOptions {
  port: number;
  token: string;
  /**
   * Private XCTest API (default `true`): quiescence waits off and synthesised taps (§9.1, R1).
   * `false` runs on public API only, for comparison.
   */
  privateApi?: boolean;
  idleTimeoutMs?: number;
  /** Spike setting: how long a synthesised tap holds the touch (default 50 ms). */
  tapHoldMs?: number;
}

/**
 * Environment for `xcodebuild`: it forwards `TEST_RUNNER_*` variables to the runner with the
 * prefix removed (protocol.md §4.4). Merged over `base` (defaults to `process.env`).
 *
 * @example
 * ```ts
 * runnerEnv({ port: 8100, token }, {}).TEST_RUNNER_PRISM_PORT; // '8100'
 * ```
 */
export function runnerEnv(
  o: RunnerEnvOptions,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    TEST_RUNNER_PRISM_PORT: String(o.port),
    TEST_RUNNER_PRISM_TOKEN: o.token,
    TEST_RUNNER_PRISM_PRIVATE_API: o.privateApi === false ? 'off' : 'on',
  };
  if (o.idleTimeoutMs !== undefined)
    env['TEST_RUNNER_PRISM_IDLE_TIMEOUT_MS'] = String(o.idleTimeoutMs);
  if (o.tapHoldMs !== undefined) env['TEST_RUNNER_PRISM_TAP_HOLD_MS'] = String(o.tapHoldMs);
  return env;
}

/**
 * Replaces every occurrence of each secret with `***` (protocol.md §11 rule 4).
 *
 * @example
 * ```ts
 * maskSecrets(`token=${token}`, [token]); // 'token=***'
 * ```
 */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length > 0) out = out.split(s).join('***');
  return out;
}

/** The ready line the runner prints (same shape as Android's, protocol.md §4.3). */
export interface ReadyLine {
  port: number;
  instanceId: string;
  protocol: string;
}

/**
 * Parses `PRISM_AGENT_READY port=<n> instance=<id> protocol=<v>` anywhere in a line (xcodebuild
 * prefixes test output).
 *
 * @example
 * ```ts
 * parseReadyLine('PRISM_AGENT_READY port=8100 instance=k7q2xm4p protocol=1.0.0');
 * // { port: 8100, instanceId: 'k7q2xm4p', protocol: '1.0.0' }
 * ```
 */
export function parseReadyLine(line: string): ReadyLine | undefined {
  const m = /PRISM_AGENT_READY port=(\d+) instance=([a-z2-7]{8}) protocol=(\d+\.\d+\.\d+)/.exec(
    line,
  );
  if (!m) return undefined;
  return { port: Number(m[1]), instanceId: m[2] ?? '', protocol: m[3] ?? '' };
}

/**
 * Parses `PRISM_AGENT_FAILED <reason>`.
 *
 * @example
 * ```ts
 * parseFailedLine('PRISM_AGENT_FAILED missing or short PRISM_TOKEN'); // 'missing or short PRISM_TOKEN'
 * ```
 */
export function parseFailedLine(line: string): string | undefined {
  const m = /PRISM_AGENT_FAILED (.*)$/.exec(line);
  return m ? (m[1] ?? '').trim() : undefined;
}
