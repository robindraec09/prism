/**
 * The subset of the host<->agent protocol (docs/design/protocol.md) that the P0-10 spike uses.
 * Shared types live in `@prismtest/core`; the spike keeps its own small set, like the P0-09
 * Android host, until the iOS driver implements the driver interface.
 */

/** Protocol range this host speaks. */
export const HOST_PROTOCOL = { min: '1.0', max: '1.0' } as const;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Screen {
  width: number;
  height: number;
  scale: number;
  rotation: 0 | 90 | 180 | 270;
  orientation: string;
}

/** Normalised UI node (protocol.md §2.2). */
export interface UiNode {
  id: string;
  role: string;
  name: string | null;
  text: string | null;
  value: string | null;
  hint?: string | null;
  testId: string | null;
  nativeType: string;
  bounds: Rect;
  visible: boolean;
  onScreen: boolean;
  enabled: boolean;
  focused: boolean;
  selected: boolean;
  checked: boolean | 'mixed' | null;
  scrollable: boolean;
  password: boolean;
  webContent: boolean;
  context: string;
  children: UiNode[];
  raw?: Record<string, unknown>;
}

export interface Snapshot {
  snapshotId: string;
  capturedAt: string;
  platform: string;
  screen: Screen;
  idle?: { settled: boolean; waitedMs: number };
  root: UiNode;
  nodeCount: number;
  truncated: boolean;
  /** Runner extension (not in protocol 1.0): ms spent in XCTest's snapshot. */
  captureMs?: number;
}

export interface HelloResult {
  protocol: { selected: string; min: string; max: string };
  agent: { name: string; version: string; platform: string; instanceId: string };
  capabilities: string[];
  device: {
    platform: string;
    osVersion: string;
    model: string;
    emulator: boolean;
    screen: Screen;
    udid?: string;
    locale?: string;
    timeZone?: string;
  };
  /** Runner extension (not in protocol 1.0): private API switches. */
  diagnostics?: Record<string, unknown>;
}

export interface ActionResult {
  at: Point;
  durationMs: number;
  /** Runner extension (not in protocol 1.0): tap path diagnostics. */
  debug?: { interfaceOrientation?: number; submitMs?: number; confirmMs?: number };
}

export interface Timing {
  startedAt: string;
  durationMs: number;
  implicitWaitMs?: number;
}

export interface ProtocolErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface CommandRequest {
  v: string;
  id: string;
  cmd: string;
  session?: string;
  params: Record<string, unknown>;
  timeoutMs?: number;
}

export type CommandResponse<T> =
  | { v: string; id: string; ok: true; result: T; timing: Timing }
  | { v: string; id: string; ok: false; error: ProtocolErrorBody; timing?: Timing };

/**
 * An `ok: false` answer, or a host-synthesised `agent-crashed` (protocol.md §6.3).
 *
 * @example
 * ```ts
 * try {
 *   await client.command('element.find', { locator });
 * } catch (e) {
 *   if (e instanceof AgentError && e.code === 'unsupported') console.log('host fallback');
 * }
 * ```
 */
export class AgentError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(body: ProtocolErrorBody) {
    super(`${body.code}: ${body.message}`);
    this.name = 'AgentError';
    this.code = body.code;
    this.retryable = body.retryable;
    this.details = body.details;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validates a decoded response envelope against the request it answers. Throws a plain `Error`
 * for envelopes that break the protocol, never for `ok: false` answers.
 *
 * @example
 * ```ts
 * const res = parseResponse(JSON.parse(body), 'r-1');
 * if (res.ok) console.log(res.result);
 * ```
 */
export function parseResponse<T = unknown>(body: unknown, expectedId: string): CommandResponse<T> {
  if (!isObject(body)) throw new Error('Runner response is not a JSON object');
  if (typeof body['v'] !== 'string' || !/^\d+\.\d+$/.test(body['v'])) {
    throw new Error('Runner response has no valid "v"');
  }
  if (body['id'] !== expectedId) {
    throw new Error(
      `Runner response id ${JSON.stringify(body['id'])} does not match request ${expectedId}`,
    );
  }
  if (body['ok'] === true) {
    if (!isObject(body['result'])) throw new Error('Runner response ok:true without "result"');
    if (!isObject(body['timing'])) throw new Error('Runner response without "timing"');
    return body as unknown as CommandResponse<T>;
  }
  if (body['ok'] === false) {
    const err = body['error'];
    if (
      !isObject(err) ||
      typeof err['code'] !== 'string' ||
      typeof err['message'] !== 'string' ||
      typeof err['retryable'] !== 'boolean'
    ) {
      throw new Error('Runner response ok:false without a valid "error"');
    }
    return body as unknown as CommandResponse<T>;
  }
  throw new Error('Runner response has no boolean "ok"');
}

/**
 * Pre-order walk of a tree, with each node's ancestors (root first).
 *
 * @example
 * ```ts
 * for (const { node, ancestors } of walk(snapshot.root)) console.log(ancestors.length, node.role);
 * ```
 */
export function* walk(
  root: UiNode,
  ancestors: UiNode[] = [],
): Generator<{ node: UiNode; ancestors: UiNode[] }> {
  yield { node: root, ancestors };
  const next = [...ancestors, root];
  for (const child of root.children) yield* walk(child, next);
}

/**
 * First node in pre-order with the given `testId`.
 *
 * @example
 * ```ts
 * const button = findByTestId(snapshot.root, 'fixture.tapMe');
 * ```
 */
export function findByTestId(root: UiNode, testId: string): UiNode | undefined {
  for (const { node } of walk(root)) if (node.testId === testId) return node;
  return undefined;
}

/**
 * Centre of a rectangle.
 *
 * @example
 * ```ts
 * centerOf({ x: 0, y: 0, width: 10, height: 20 }); // { x: 5, y: 10 }
 * ```
 */
export function centerOf(r: Rect): Point {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}
