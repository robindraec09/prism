import type { CallOptions } from './actions.js';
import type { OpenString } from './open-string.js';

/**
 * Video container formats a screen recording may come in (CORE-9).
 *
 * @example
 * ```ts
 * import { KNOWN_VIDEO_FORMATS } from '@prismtest/core';
 *
 * KNOWN_VIDEO_FORMATS.includes('mp4'); // true
 * ```
 */
export const KNOWN_VIDEO_FORMATS = ['mp4', 'mov', 'webm'] as const;

/**
 * A video format listed in {@link KNOWN_VIDEO_FORMATS}.
 *
 * @example
 * ```ts
 * import type { KnownVideoFormat } from '@prismtest/core';
 *
 * const f: KnownVideoFormat = 'mp4';
 * ```
 */
export type KnownVideoFormat = (typeof KNOWN_VIDEO_FORMATS)[number];

/**
 * Options for {@link DriverSession.startRecording}.
 *
 * @example
 * ```ts
 * import type { RecordingOptions } from '@prismtest/core';
 *
 * const opts: RecordingOptions = { path: 'test-results/login/video.mp4', maxDurationMs: 600_000 };
 * ```
 */
export interface RecordingOptions extends CallOptions {
  /**
   * Host file to write the video to. Its directory must exist. Default: a new
   * file in the OS temporary directory. Either way the caller owns the file
   * returned by `stopRecording` (attaches, moves or deletes it).
   */
  readonly path?: string;
  /**
   * Stop recording on its own after this long. Default: no limit. Drivers
   * hide platform limits (Android `screenrecord` stops after 3 minutes) by
   * chaining segments into one file.
   */
  readonly maxDurationMs?: number;
}

/**
 * A finished screen recording, returned by {@link DriverSession.stopRecording}.
 *
 * @example
 * ```ts
 * import type { Recording } from '@prismtest/core';
 *
 * const video: Recording = {
 *   path: '/tmp/prism-rec-1.mp4', format: 'mp4', durationMs: 12_400, bytes: 1_843_200,
 *   width: 1080, height: 2400,
 * };
 * ```
 */
export interface Recording {
  /** Absolute host path of the video file. */
  readonly path: string;
  readonly format: OpenString<KnownVideoFormat>;
  readonly durationMs: number;
  /** File size in bytes. */
  readonly bytes: number;
  /** Frame width in pixels, when known. */
  readonly width?: number;
  /** Frame height in pixels, when known. */
  readonly height?: number;
}
