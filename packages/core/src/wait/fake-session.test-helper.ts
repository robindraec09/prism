// Test helper (excluded from the build): a scripted DriverSession for auto-wait tests.
import type { ActionResult, Target } from '../driver/actions.js';
import type { DriverSession, TreeOptions } from '../driver/driver.js';
import type { PrismError } from '../driver/errors.js';
import type { Platform, UiNode, UiSnapshot } from '../driver/tree.js';

export function n(id: string, init: Partial<UiNode> = {}, children: UiNode[] = []): UiNode {
  return {
    id,
    role: 'generic',
    name: null,
    text: null,
    value: null,
    testId: null,
    nativeType: 'View',
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    visible: true,
    onScreen: true,
    enabled: true,
    focused: false,
    selected: false,
    checked: null,
    scrollable: false,
    password: false,
    webContent: false,
    context: 'native',
    ...init,
    children,
  };
}

/** A native screen with the given children. */
export function screen(...children: UiNode[]): UiNode {
  return n('root', { role: 'screen' }, children);
}

export const payButton = (init: Partial<UiNode> = {}): UiNode =>
  n('pay', { role: 'button', name: 'Pay', ...init });

export interface ActionCall {
  readonly verb: string;
  readonly target: Target | undefined;
  readonly options: Readonly<Record<string, unknown>> | undefined;
  readonly text?: string;
  readonly at: number;
}

/** What an action call does: succeed, or reject with the error. */
export type Outcome = 'ok' | Error;

export interface FakeOptions {
  readonly platform?: Platform;
  /** Roots the successive `tree()` calls return; the last one repeats. */
  readonly roots?: readonly UiNode[];
  /** Errors successive `tree()` calls reject with before returning roots (undefined = answer). */
  readonly treeErrors?: readonly (PrismError | undefined)[];
  /** Outcomes of successive action calls; the last one repeats. Default `['ok']`. */
  readonly outcomes?: readonly Outcome[];
  /** Whether snapshots report `idle.settled: true`. Default true. */
  readonly settled?: boolean;
  /** Optional driver methods to leave out. */
  readonly omit?: readonly string[];
  /** Session capabilities. Default none. */
  readonly capabilities?: readonly string[];
  /** Methods (`tree`, `tap`, …) whose calls never settle, like a stuck device. */
  readonly hang?: readonly string[];
  /** `tree()` calls from this index on (0-based) never settle. */
  readonly hangTreeFrom?: number;
  /** How long each `tree()` call takes, in ms (uses `setTimeout`, so fake timers apply). */
  readonly treeDelayMs?: number;
}

export interface Fake {
  readonly session: DriverSession;
  readonly trees: (TreeOptions | undefined)[];
  readonly actions: ActionCall[];
}

export function fakeSession(options: FakeOptions = {}): Fake {
  const platform = options.platform ?? 'android';
  const roots = options.roots ?? [screen(payButton())];
  const outcomes = options.outcomes ?? ['ok'];
  const trees: (TreeOptions | undefined)[] = [];
  const actions: ActionCall[] = [];
  const screenInfo = {
    width: 400,
    height: 800,
    scale: 2,
    rotation: 0,
    orientation: 'portrait',
  } as const;

  const hang = new Set(options.hang ?? []);
  const never = new Promise<never>(() => undefined);

  const tree = async (opts?: TreeOptions): Promise<UiSnapshot> => {
    const i = trees.length;
    trees.push(opts);
    if (hang.has('tree') || i >= (options.hangTreeFrom ?? Infinity)) return never;
    const delay = options.treeDelayMs ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const error = options.treeErrors?.[i];
    if (error !== undefined) throw error;
    const root = roots[Math.min(i, roots.length - 1)] ?? screen();
    return {
      snapshotId: `abc.s-${i + 1}`,
      capturedAt: '2026-12-03T10:00:00.000Z',
      platform,
      screen: screenInfo,
      idle: { settled: options.settled ?? true, waitedMs: 0 },
      root,
      nodeCount: 1,
      truncated: false,
    };
  };

  const act =
    (verb: string) =>
    async (...args: unknown[]): Promise<ActionResult> => {
      const [target, second, third] = args as [Target | undefined, unknown, unknown];
      const isType = verb === 'type';
      const isSetValue = verb === 'setValue';
      const opts = (isType || isSetValue ? third : second) as Record<string, unknown> | undefined;
      actions.push({
        verb,
        target,
        options: opts,
        ...(isType ? { text: second as string } : {}),
        at: Date.now(),
      });
      if (hang.has(verb)) return never;
      const outcome = outcomes[Math.min(actions.length - 1, outcomes.length - 1)] ?? 'ok';
      if (outcome !== 'ok') throw outcome;
      return { at: { x: 5, y: 5 }, durationMs: 1 };
    };

  const all: Record<string, unknown> = {
    info: {
      id: 'abc.sess-1',
      platform,
      device: { platform, osVersion: '1', model: 'test', emulator: true, screen: screenInfo },
    },
    capabilities: new Set<string>(options.capabilities ?? []),
    tree,
    tap: act('tap'),
    doubleTap: act('doubleTap'),
    hover: act('hover'),
    longPress: act('longPress'),
    clear: act('clear'),
    setValue: act('setValue'),
    type: act('type'),
    screenshot: async () => {
      throw new Error('not used');
    },
    close: async () => undefined,
  };
  const omit = new Set(options.omit ?? []);
  const kept = Object.fromEntries(Object.entries(all).filter(([name]) => !omit.has(name)));
  return { session: kept as unknown as DriverSession, trees, actions };
}

/** Awaits a promise that must reject and returns its error. */
export async function rejection(promise: Promise<unknown>): Promise<PrismError> {
  try {
    await promise;
  } catch (error) {
    return error as PrismError;
  }
  throw new Error('expected the promise to reject, but it resolved');
}

/** Starts a promise and records how it settles, so a rejection is never unhandled. */
export function track<T>(promise: Promise<T>): {
  readonly done: () => boolean;
  readonly value: () => T | undefined;
  readonly error: () => PrismError;
} {
  let state: { done: boolean; value?: T; error?: unknown } = { done: false };
  promise.then(
    (value) => (state = { done: true, value }),
    (error: unknown) => (state = { done: true, error }),
  );
  return {
    done: () => state.done,
    value: () => state.value,
    error: () => {
      if (state.error === undefined)
        throw new Error(`expected a rejection, got ${String(state.done)}`);
      return state.error as PrismError;
    },
  };
}
