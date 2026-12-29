/**
 * `@prismtest/ios`: host side of the iOS driver (macOS only). P0-10 spike: simulator control,
 * XCTest runner launcher, protocol client and the z-order checks. The driver interface
 * implementation follows in phase 2.
 */
export {
  RunnerClient,
  TRANSPORT_GRACE_MS,
  type CallStats,
  type RunnerClientOptions,
} from './client.js';
export {
  contains,
  hitTest,
  intersect,
  isTransparent,
  nearestTestId,
  visibleFrame,
  type HitTestResult,
} from './hittest.js';
export {
  freePort,
  generateToken,
  launchRunner,
  type LaunchRunnerOptions,
  type RunningRunner,
} from './launcher.js';
export {
  AgentError,
  centerOf,
  findByTestId,
  HOST_PROTOCOL,
  parseResponse,
  walk,
  type ActionResult,
  type CommandRequest,
  type CommandResponse,
  type HelloResult,
  type Point,
  type ProtocolErrorBody,
  type Rect,
  type Screen,
  type Snapshot,
  type Timing,
  type UiNode,
} from './protocol.js';
export {
  execRunner,
  iosRuntimeVersion,
  parseSimDevices,
  pickSimulator,
  Simctl,
  type CommandRunner,
  type SimDevice,
} from './simctl.js';
export { percentile, summarize, type Summary } from './stats.js';
export {
  buildForTestingArgs,
  FIXTURE_APP_ID,
  maskSecrets,
  parseFailedLine,
  parseReadyLine,
  RUNNER_APP_ID,
  RUNNER_PROJECT,
  RUNNER_SCHEME,
  RUNNER_TEST,
  runnerEnv,
  testWithoutBuildingArgs,
  type ReadyLine,
  type RunnerBuildOptions,
  type RunnerEnvOptions,
} from './xcodebuild.js';
export {
  BACKGROUND,
  comparable,
  evaluateProbe,
  parseLastHit,
  PROBES,
  type ProbeOutcome,
  type ProbeSpec,
  type SubjectOrder,
} from './zorder.js';
