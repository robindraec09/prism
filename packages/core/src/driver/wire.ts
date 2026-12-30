import type { Capability } from './capabilities.js';
import type { WebViewDescriptor } from './contexts.js';
import { PrismError, type WireError } from './errors.js';
import type { Rect, Rotation } from './geometry.js';
import type { OpenString } from './open-string.js';
import type { ImageFormat } from './screenshot.js';
import type { DeviceInfo } from './driver.js';
import type { Platform } from './tree.js';

/**
 * The host↔agent protocol version these types implement
 * (`docs/design/protocol.md`).
 *
 * @example
 * ```ts
 * import { PROTOCOL_VERSION } from '@prismtest/core';
 *
 * PROTOCOL_VERSION; // '1.1.0'
 * ```
 */
export const PROTOCOL_VERSION = '1.1.0';

/**
 * A `MAJOR.MINOR` protocol version, as negotiated in `hello` and sent as `v`.
 * Both parts are integers, so a full `MAJOR.MINOR.PATCH` version such as
 * {@link PROTOCOL_VERSION} does not fit; convert it with {@link toWireVersion}.
 *
 * @example
 * ```ts
 * import type { ProtocolVersion } from '@prismtest/core';
 *
 * const v: ProtocolVersion = '1.0';
 * // const bad: ProtocolVersion = '1.0.0'; // type error
 * ```
 */
export type ProtocolVersion = `${bigint}.${bigint}`;

const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?$/;

/**
 * Converts a protocol version to the `MAJOR.MINOR` form used on the wire.
 * The patch number is dropped, because patch changes are ignored in
 * negotiation (protocol.md §5.1).
 *
 * @param version - `MAJOR.MINOR` or `MAJOR.MINOR.PATCH`, non-negative integers without leading zeros.
 * @returns The `MAJOR.MINOR` version.
 * @throws {@link RangeError}
 * Thrown if `version` has another shape.
 *
 * @example
 * ```ts
 * import { PROTOCOL_VERSION, toWireVersion } from '@prismtest/core';
 *
 * toWireVersion(PROTOCOL_VERSION); // '1.1'
 * toWireVersion('1.3'); // '1.3'
 * ```
 */
export function toWireVersion(version: string): ProtocolVersion {
  const match = versionPattern.exec(version);
  if (match === null) {
    throw new RangeError(
      `toWireVersion() expected a protocol version like "1.0" or "1.0.0", but got ${JSON.stringify(version)}. ` +
        'Use the version from protocol.md or GET /version, not an npm package version with a pre-release tag.',
    );
  }
  return `${match[1]}.${match[2]}` as ProtocolVersion;
}

/**
 * A supported version range (wire type `ProtocolRange`).
 *
 * @example
 * ```ts
 * import type { ProtocolRange } from '@prismtest/core';
 *
 * const range: ProtocolRange = { min: '1.0', max: '1.0' };
 * ```
 */
export interface ProtocolRange {
  readonly min: ProtocolVersion;
  readonly max: ProtocolVersion;
}

/**
 * The protocol versions a host built on this core speaks: every minor
 * version of major 1 up to {@link PROTOCOL_VERSION}. Hosts send it in
 * `hello`, so agents that implement only 1.0 keep working (protocol.md §5.5).
 *
 * @example
 * ```ts
 * import { PROTOCOL_RANGE } from '@prismtest/core';
 *
 * PROTOCOL_RANGE; // { min: '1.0', max: '1.1' }
 * ```
 */
export const PROTOCOL_RANGE: ProtocolRange = Object.freeze({
  min: '1.0',
  max: toWireVersion(PROTOCOL_VERSION),
});

function parseWireVersion(version: string, what: string): [number, number] {
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(version);
  if (match === null) {
    throw new RangeError(
      `negotiateProtocol() expected ${what} to be a MAJOR.MINOR version like "1.0", but got ${JSON.stringify(version)}.`,
    );
  }
  return [Number(match[1]), Number(match[2])];
}

function compareVersions(a: [number, number], b: [number, number]): number {
  return a[0] === b[0] ? a[1] - b[1] : a[0] - b[0];
}

function checkedRange(range: ProtocolRange, who: string): [[number, number], [number, number]] {
  const min = parseWireVersion(range.min, `${who}.min`);
  const max = parseWireVersion(range.max, `${who}.max`);
  if (compareVersions(min, max) > 0) {
    throw new RangeError(
      `negotiateProtocol() got an empty ${who} range: min ${range.min} is above max ${range.max}.`,
    );
  }
  return [min, max];
}

/**
 * Picks the protocol version a host and an agent use: the highest
 * `MAJOR.MINOR` both ranges contain (protocol.md §5.1). Agents do this when
 * they answer `hello`; hosts use it to check the `selected` version an agent
 * returned, and test fakes use it to answer like a real agent.
 *
 * @param host - The host's range, normally {@link PROTOCOL_RANGE}.
 * @param agent - The agent's range, from `GET /version` or the `hello` result.
 * @returns The selected version.
 * @throws {@link PrismError}
 * `version-mismatch` when the ranges do not overlap; the message names both
 * ranges and the fix, and `details` holds them as `expected` (host) and
 * `actual` (agent).
 * @throws {@link RangeError}
 * Thrown if a range is malformed or has `min` above `max`.
 *
 * @example
 * ```ts
 * import { PROTOCOL_RANGE, negotiateProtocol } from '@prismtest/core';
 *
 * // A 1.1 host and an agent that implements only 1.0:
 * negotiateProtocol(PROTOCOL_RANGE, { min: '1.0', max: '1.0' }); // '1.0'
 * ```
 */
export function negotiateProtocol(host: ProtocolRange, agent: ProtocolRange): ProtocolVersion {
  const [hostMin, hostMax] = checkedRange(host, 'host');
  const [agentMin, agentMax] = checkedRange(agent, 'agent');
  const low = compareVersions(hostMin, agentMin) >= 0 ? host.min : agent.min;
  const high = compareVersions(hostMax, agentMax) <= 0 ? hostMax : agentMax;
  if (compareVersions(parseWireVersion(low, 'low'), high) > 0) {
    throw new PrismError({
      code: 'version-mismatch',
      message:
        `No common protocol version: this host speaks ${host.min} to ${host.max}, the agent ${agent.min} to ${agent.max}. ` +
        'Install the agent bundled with this host version (the driver reinstalls it once by itself, protocol.md §5.2 rule 5), ' +
        'or use a host release that supports the agent.',
      details: {
        expected: { min: host.min, max: host.max },
        actual: { min: agent.min, max: agent.max },
      },
    });
  }
  return `${high[0]}.${high[1]}` as ProtocolVersion;
}

/**
 * Identifies an on-device agent process (wire type `AgentInfo`).
 *
 * @example
 * ```ts
 * import type { AgentInfo } from '@prismtest/core';
 *
 * const agent: AgentInfo = {
 *   name: 'prism-android-agent', version: '0.1.0', platform: 'android', instanceId: 'k7q2xm4p',
 * };
 * ```
 */
export interface AgentInfo {
  readonly name: string;
  readonly version: string;
  readonly platform?: Platform;
  /** 8 lower-case base32 characters; changes when the agent restarts. */
  readonly instanceId: string;
}

/**
 * Agent-reported timing of one command (wire type `Timing`).
 *
 * @example
 * ```ts
 * import type { Timing } from '@prismtest/core';
 *
 * const t: Timing = { startedAt: '2026-11-27T10:15:05.110Z', durationMs: 71, implicitWaitMs: 0 };
 * ```
 */
export interface Timing {
  readonly startedAt: string;
  readonly durationMs: number;
  /** Time spent in waits the platform forced (protocol.md §9.1). */
  readonly implicitWaitMs?: number;
}

/**
 * A command request (protocol.md §6.1).
 *
 * @typeParam P - Shape of `params`.
 *
 * @example
 * ```ts
 * import type { WireRequest } from '@prismtest/core';
 *
 * const req: WireRequest = {
 *   v: '1.0', id: 'r-13', session: 'k7q2xm4p.sess-1', cmd: 'action.tap',
 *   params: { target: { node: { snapshotId: 'k7q2xm4p.s-4', nodeId: 'n5' } } },
 * };
 * ```
 */
export interface WireRequest<P extends object = Readonly<Record<string, unknown>>> {
  readonly v: ProtocolVersion;
  readonly id: string;
  readonly cmd: string;
  /** Required except for `hello`, `session.start` and `device.info`. */
  readonly session?: string;
  readonly params: P;
  readonly timeoutMs?: number;
}

/**
 * A successful response.
 *
 * @typeParam R - Shape of `result`.
 *
 * @example
 * ```ts
 * import type { WireSuccess } from '@prismtest/core';
 *
 * const res: WireSuccess<{ session: string }> = {
 *   v: '1.0', id: 'r-2', ok: true, result: { session: 'k7q2xm4p.sess-1' },
 *   timing: { startedAt: '2026-11-27T10:15:03.000Z', durationMs: 12 },
 * };
 * ```
 */
export interface WireSuccess<R> {
  readonly v: ProtocolVersion;
  readonly id: string;
  readonly ok: true;
  readonly result: R;
  readonly timing: Timing;
}

/**
 * A failed response. `timing` is absent only on host-synthesised
 * `agent-crashed` errors.
 *
 * @example
 * ```ts
 * import type { WireFailure } from '@prismtest/core';
 *
 * const res: WireFailure = {
 *   v: '1.0', id: 'r-21', ok: false,
 *   error: { code: 'element-not-found', message: 'No node matched …', retryable: true },
 *   timing: { startedAt: '2026-11-27T10:15:09.300Z', durationMs: 38 },
 * };
 * ```
 */
export interface WireFailure {
  readonly v: ProtocolVersion;
  readonly id: string;
  readonly ok: false;
  readonly error: WireError;
  readonly timing?: Timing;
}

/**
 * A command response (protocol.md §6.2), discriminated by `ok`.
 *
 * @typeParam R - Shape of `result` on success.
 *
 * @example
 * ```ts
 * import { PrismError, type WireResponse } from '@prismtest/core';
 *
 * function unwrap<R>(res: WireResponse<R>): R {
 *   if (!res.ok) throw PrismError.fromWire(res.error);
 *   return res.result;
 * }
 * ```
 */
export type WireResponse<R = Readonly<Record<string, unknown>>> = WireSuccess<R> | WireFailure;

/**
 * Event sources defined by protocol 1.0. Kept in sync with
 * `KnownEventSource` in `protocol.schema.json` by a unit test.
 *
 * @example
 * ```ts
 * import { KNOWN_EVENT_SOURCES } from '@prismtest/core';
 *
 * KNOWN_EVENT_SOURCES; // ['agent', 'host']
 * ```
 */
export const KNOWN_EVENT_SOURCES = ['agent', 'host'] as const;

/**
 * An event source defined by protocol 1.0.
 *
 * @example
 * ```ts
 * import type { KnownEventSource } from '@prismtest/core';
 *
 * const s: KnownEventSource = 'agent';
 * ```
 */
export type KnownEventSource = (typeof KNOWN_EVENT_SOURCES)[number];

/**
 * An agent→host event frame (protocol.md §8).
 *
 * @typeParam D - Shape of `data`.
 *
 * @example
 * ```ts
 * import type { WireEvent } from '@prismtest/core';
 *
 * const ev: WireEvent<{ appId: string; kind: string }> = {
 *   v: '1.0', event: 'app.crashed', session: 'k7q2xm4p.sess-1', seq: 4,
 *   time: '2026-11-27T10:16:00.000Z', source: 'agent', data: { appId: 'com.example.shop', kind: 'crash' },
 * };
 * ```
 */
export interface WireEvent<D extends object = Readonly<Record<string, unknown>>> {
  readonly v: ProtocolVersion;
  readonly event: string;
  readonly session: string;
  /** Monotonic per session, starting at 1. */
  readonly seq: number;
  readonly time: string;
  readonly source: OpenString<KnownEventSource>;
  readonly data: D;
}

/**
 * Host→agent frame asking to replay events after a reconnect.
 *
 * @example
 * ```ts
 * import type { ResumeFrame } from '@prismtest/core';
 *
 * const f: ResumeFrame = { type: 'resume', session: 'k7q2xm4p.sess-1', afterSeq: 12 };
 * ```
 */
export interface ResumeFrame {
  readonly type: 'resume';
  readonly session: string;
  readonly afterSeq: number;
}

/**
 * Agent→host frame saying that requested events are no longer buffered.
 *
 * @example
 * ```ts
 * import type { GapFrame } from '@prismtest/core';
 *
 * const f: GapFrame = { type: 'gap', session: 'k7q2xm4p.sess-1', fromSeq: 13, toSeq: 40 };
 * ```
 */
export interface GapFrame {
  readonly type: 'gap';
  readonly session: string;
  readonly fromSeq: number;
  readonly toSeq: number;
}

/**
 * Parameters of `hello`.
 *
 * @example
 * ```ts
 * import type { HelloParams } from '@prismtest/core';
 *
 * const p: HelloParams = {
 *   client: { name: '@prismtest/android', version: '0.1.0' },
 *   protocol: { min: '1.0', max: '1.0' },
 *   want: ['find.agent'],
 * };
 * ```
 */
export interface HelloParams {
  readonly client: { readonly name: string; readonly version: string };
  readonly protocol: ProtocolRange;
  readonly want?: readonly Capability[];
}

/**
 * Result of `hello`.
 *
 * @example
 * ```ts
 * import type { HelloResult } from '@prismtest/core';
 *
 * const canFind = (r: HelloResult) => r.capabilities.includes('find.agent');
 * ```
 */
export interface HelloResult {
  readonly protocol: ProtocolRange & { readonly selected: ProtocolVersion };
  readonly agent: AgentInfo & { readonly platform: Platform };
  readonly capabilities: readonly Capability[];
  readonly device: DeviceInfo;
}

/**
 * Body of the unversioned `GET /version`.
 *
 * @example
 * ```ts
 * import type { VersionBody } from '@prismtest/core';
 *
 * const b: VersionBody = {
 *   protocol: { min: '1.0', max: '1.0' },
 *   agent: { name: 'prism-android-agent', version: '0.1.0', instanceId: 'k7q2xm4p' },
 * };
 * ```
 */
export interface VersionBody {
  readonly protocol: ProtocolRange;
  readonly agent: AgentInfo;
}

/**
 * Body of `GET /v1/health`.
 *
 * @example
 * ```ts
 * import type { HealthBody } from '@prismtest/core';
 *
 * const idle = (h: HealthBody) => h.running === null;
 * ```
 */
export interface HealthBody {
  readonly ok: boolean;
  readonly instanceId: string;
  readonly uptimeMs: number;
  readonly session: string | null;
  readonly running: { readonly id: string; readonly cmd: string; readonly forMs: number } | null;
}

/**
 * A screenshot in wire form: base64 `data` or an `artifactId`, never both.
 * Host drivers convert it to a `Screenshot` with decoded bytes.
 *
 * @example
 * ```ts
 * import type { WireScreenshot } from '@prismtest/core';
 *
 * const s: WireScreenshot = {
 *   format: 'png', width: 1080, height: 2400, scale: 3, rotation: 0,
 *   capturedAt: '2026-11-27T10:15:06.000Z', artifactId: 'a-7',
 * };
 * ```
 */
export type WireScreenshot = {
  readonly format: ImageFormat;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly rotation: Rotation;
  readonly region?: Rect;
  readonly capturedAt: string;
} & (
  | { readonly data: string; readonly artifactId?: never }
  | { readonly artifactId: string; readonly data?: never }
);

/**
 * The result of the agent command `context.list` (protocol 1.1, §7.1): the
 * `webview` nodes of one snapshot. Host drivers join them with the web
 * backend's pages into `ContextList` entries (§4.5.1); a 1.0 agent
 * answers `unsupported` instead.
 *
 * @example
 * ```ts
 * import type { WireContextListResult } from '@prismtest/core';
 *
 * const r: WireContextListResult = {
 *   snapshotId: 'k7q2xm4p.s-31',
 *   webviews: [{ nodeId: 'n14', snapshotId: 'k7q2xm4p.s-31', appId: 'com.example.shop',
 *     bounds: { x: 0, y: 80, width: 411, height: 786 }, onScreen: true }],
 * };
 * ```
 */
export interface WireContextListResult {
  /** The snapshot the agent took; every descriptor carries the same ID. */
  readonly snapshotId: string;
  readonly webviews: readonly WebViewDescriptor[];
}
