/**
 * Messages between the host (`runTests`) and its worker processes, over
 * Node's IPC channel. Internal to one package version, so not versioned
 * (runner.md §5). Routing fields (`type`, `file`, `index`, `stream`) are
 * never masked; only free text is (runner.md §7).
 */
import type { LaunchConfig } from '../launch/options.js';
import type { AttemptStatus, SerializedError, SourceLocation } from './types.js';

/** Settings a worker gets once, at start-up. */
export interface WorkerConfig {
  readonly workerIndex: number;
  readonly timeoutMs: number;
  readonly retries: number;
  readonly actionTimeoutMs?: number;
  readonly expectTimeoutMs?: number;
  /** `RunConfig.use`, merged with the project's `use` and checked by the host. */
  readonly use?: LaunchConfig;
  /** The project this worker runs; absent when the run has no projects. */
  readonly project?: string;
  readonly secrets: readonly string[];
  /** `RunConfig.maxCookiePairs`, checked by the host. */
  readonly maxCookiePairs: number;
  /** `RunConfig.grep`, compiled and checked by the host. */
  readonly grep?: { readonly source: string; readonly flags: string };
  /** How often to send `alive`; 0 for never. */
  readonly heartbeatMs: number;
}

/** One test to run in a job, and which attempt it is. */
export interface JobEntry {
  readonly index: number;
  readonly attempt: number;
}

export type HostMessage =
  | { readonly type: 'init'; readonly config: WorkerConfig }
  | {
      readonly type: 'runFile';
      readonly file: string;
      /** `all`: every test, first attempt. Otherwise only these tests (a resumed file). */
      readonly run: 'all' | readonly JobEntry[];
    }
  | { readonly type: 'stop' };

/** A test as the worker collected it. */
export interface CollectedTest {
  readonly index: number;
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly location?: SourceLocation;
  readonly retries: number;
  readonly timeoutMs: number;
}

/** One attempt as a worker reports it; the host adds output. */
export interface AttemptReport {
  readonly attempt: number;
  readonly status: AttemptStatus;
  readonly durationMs: number;
  readonly startTime: number;
  readonly errors: readonly SerializedError[];
}

export type WorkerMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'alive' }
  /** A secret registered in the worker (for example by `act()`), so the host masks it too. */
  | { readonly type: 'secret'; readonly text: string }
  /** A cookie registered in the worker (`registerCookiePair`), so the host masks its `name=value` too. */
  | { readonly type: 'cookie'; readonly name: string; readonly value: string }
  /** The worker's registry refused a new cookie pair: it holds `maxCookiePairs`. Sent once. */
  | { readonly type: 'cookieCap' }
  | {
      readonly type: 'fileCollected';
      readonly file: string;
      readonly tests: readonly CollectedTest[];
      /** `true` when the file uses `test.only` or `describe.only`. */
      readonly hasOnly: boolean;
      /** Where they were used, as far as the call sites are known. */
      readonly onlyAt: readonly SourceLocation[];
    }
  | {
      readonly type: 'testBegin';
      readonly file: string;
      readonly index: number;
      readonly attempt: number;
    }
  | {
      readonly type: 'testEnd';
      readonly file: string;
      readonly index: number;
      readonly result: AttemptReport;
    }
  | {
      readonly type: 'output';
      readonly stream: 'stdout' | 'stderr';
      readonly text: string;
      readonly file?: string;
      readonly index?: number;
      readonly attempt?: number;
    }
  | { readonly type: 'error'; readonly error: SerializedError; readonly file?: string }
  | {
      readonly type: 'fileDone';
      readonly file: string;
      /** The worker must be replaced: a test timed out or failed with retries left (runner.md §4). */
      readonly retire: boolean;
    }
  | { readonly type: 'stopped' };
