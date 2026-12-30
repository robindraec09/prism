import type { CallOptions } from './actions.js';

/**
 * Options for `DriverSession.startRecording`.
 *
 * @example
 * ```ts
 * import type { RecordingOptions } from '@prismtest/core';
 *
 * const opts: RecordingOptions = { dir: 'test-results/checkout/video', maxDurationMs: 600_000, maxFps: 10 };
 * ```
 */
export interface RecordingOptions extends CallOptions {
  /** Host directory the driver writes the recording files into. It must exist. */
  readonly dir: string;
  /** Stop recording by itself after this long; the result then has `truncated: true`. Default: driver's choice. */
  readonly maxDurationMs?: number;
  /** Upper bound on frames per second; a driver may record fewer. */
  readonly maxFps?: number;
  /** Upper bound on the frame size in pixels; frames are scaled down to fit, keeping the aspect ratio. */
  readonly maxSize?: { readonly width: number; readonly height: number };
}

/**
 * One file of a recording. Long recordings may be split (Android
 * `screenrecord` stops after 3 minutes), and frame-based recordings (a
 * browser screencast) have one file per frame.
 *
 * @example
 * ```ts
 * import type { RecordingFile } from '@prismtest/core';
 *
 * const chunk: RecordingFile = { path: 'test-results/video/0.mp4', mimeType: 'video/mp4', offsetMs: 0, durationMs: 180_000 };
 * const frame: RecordingFile = { path: 'test-results/video/f-0042.jpeg', mimeType: 'image/jpeg', offsetMs: 4_210 };
 * ```
 */
export interface RecordingFile {
  /** Absolute or run-relative host path. */
  readonly path: string;
  /** For example `video/mp4`, `video/webm` or `image/jpeg`. */
  readonly mimeType: string;
  /** Start of this file, in milliseconds since the recording started. */
  readonly offsetMs: number;
  /** Length of a video file; absent for single frames. */
  readonly durationMs?: number;
}

/**
 * A finished recording.
 *
 * @example
 * ```ts
 * import type { Recording } from '@prismtest/core';
 *
 * const videos = (r: Recording) => r.files.filter((f) => f.mimeType.startsWith('video/'));
 * ```
 */
export interface Recording {
  /** ISO 8601 start time. */
  readonly startedAt: string;
  readonly durationMs: number;
  /** In time order. */
  readonly files: readonly RecordingFile[];
  /** `true` when `maxDurationMs` stopped the recording before `stop()`. */
  readonly truncated: boolean;
}

/**
 * A running screen recording, from `DriverSession.startRecording`.
 * Exactly one of `stop` or `abort` ends it; a second call of either is a
 * no-op that resolves like the first.
 *
 * @example
 * ```ts
 * import type { ScreenRecorder } from '@prismtest/core';
 *
 * async function keepOnFailure(recorder: ScreenRecorder, failed: boolean) {
 *   return failed ? await recorder.stop() : (await recorder.abort(), undefined);
 * }
 * ```
 */
export interface ScreenRecorder {
  /** Stops recording and returns the files, once they are complete on the host. */
  readonly stop: (options?: CallOptions) => Promise<Recording>;
  /** Stops recording and deletes what was written. */
  readonly abort: () => Promise<void>;
}
