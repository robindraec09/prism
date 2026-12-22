import { describe, expect, it } from 'vitest';
import {
  buildForTestingArgs,
  maskSecrets,
  parseFailedLine,
  parseReadyLine,
  runnerEnv,
  testWithoutBuildingArgs,
} from './xcodebuild.js';

describe('xcodebuild arguments', () => {
  it('builds for any simulator and runs only the serving test', () => {
    const build = buildForTestingArgs({ projectDir: '/r' });
    expect(build.slice(0, 1)).toEqual(['build-for-testing']);
    expect(build).toContain('generic/platform=iOS Simulator');
    expect(build).toContain('/r/build/DerivedData');
    const test = testWithoutBuildingArgs({ projectDir: '/r', udid: 'U1', derivedDataPath: '/dd' });
    expect(test).toContain('id=U1');
    expect(test).toContain('-only-testing:PrismRunner/PrismRunnerTests/testRunAgent');
    expect(test).toContain('/dd');
  });

  it('passes the port and token only through TEST_RUNNER_ variables', () => {
    const token = 'x'.repeat(43);
    const env = runnerEnv({ port: 8100, token, idleTimeoutMs: 1000 }, { PATH: '/bin' });
    expect(env).toEqual({
      PATH: '/bin',
      TEST_RUNNER_PRISM_PORT: '8100',
      TEST_RUNNER_PRISM_TOKEN: token,
      TEST_RUNNER_PRISM_QUIESCENCE: 'off',
      TEST_RUNNER_PRISM_IDLE_TIMEOUT_MS: '1000',
    });
    expect(testWithoutBuildingArgs({ projectDir: '/r', udid: 'U' }).join(' ')).not.toContain(token);
    expect(
      runnerEnv({ port: 1, token, quiescence: 'public' }, {}).TEST_RUNNER_PRISM_QUIESCENCE,
    ).toBe('public');
  });

  it('masks secrets and parses runner lines', () => {
    expect(maskSecrets('a SECRET b SECRET', ['SECRET', ''])).toBe('a *** b ***');
    expect(
      parseReadyLine(
        '2026-12-22 PrismRunner[1:2] PRISM_AGENT_READY port=8100 instance=k7q2xm4p protocol=1.0.0',
      ),
    ).toEqual({ port: 8100, instanceId: 'k7q2xm4p', protocol: '1.0.0' });
    expect(parseReadyLine('PRISM_AGENT_READY port=x')).toBeUndefined();
    expect(parseFailedLine('t PRISM_AGENT_FAILED missing or short PRISM_TOKEN ')).toBe(
      'missing or short PRISM_TOKEN',
    );
    expect(parseFailedLine('other')).toBeUndefined();
  });
});
