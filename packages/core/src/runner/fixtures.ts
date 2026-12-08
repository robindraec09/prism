import { PrismError } from '../driver/errors.js';
import type { TestInfo, WorkerInfo } from './types.js';

/** Fixture names a function asks for: the names it destructures, or all (`...rest`). */
export interface Requested {
  readonly all: boolean;
  readonly names: readonly string[];
}

/** Fixture definition after `test.extend()` normalised it (runner.md §3). */
export interface FixtureDef {
  readonly name: string;
  readonly scope: 'test' | 'worker';
  readonly auto: boolean;
  /** Own setup time limit (worker fixtures); default: the config's `timeoutMs`. */
  readonly timeoutMs: number | undefined;
  /** A fixture function, or `undefined` for a constant `value`. */
  readonly fn: FixtureFn | undefined;
  readonly value: unknown;
  readonly requested: Requested;
  /**
   * Set up only when asked for by name, never through a rest element: the
   * built-in `app` fixture starts a browser or device (launch.md §4).
   */
  readonly byNameOnly?: boolean;
}

export type FixtureFn = (
  fixtures: Record<string, unknown>,
  use: (value: unknown) => Promise<void>,
  info: TestInfo | WorkerInfo,
) => unknown;

/** Fixtures known to one `test` object, by name. */
export type FixtureRegistry = ReadonlyMap<string, FixtureDef>;

const NONE: Requested = { all: false, names: [] };

/**
 * Reads the names a function destructures in its first parameter, from its
 * source (Playwright's rule; runner.md §3). `({ a, b: x, c = 1 }) => …` asks
 * for `a`, `b` and `c`; a rest element asks for all; a parameter that is not
 * an object pattern, or no parameter, asks for none.
 */
export function requestedFixtures(fn: (...args: never[]) => unknown): Requested {
  const params = firstParam(Function.prototype.toString.call(fn));
  if (params === undefined || !params.startsWith('{')) return NONE;
  const body = matchingBody(params);
  if (body === undefined) return NONE;
  const names: string[] = [];
  for (const part of splitTopLevel(body)) {
    const p = part.trim();
    if (p === '') continue;
    if (p.startsWith('...')) return { all: true, names };
    const key = /^(?:(["'])(.*?)\1|([A-Za-z_$][\w$]*))/.exec(p);
    const name = key?.[2] ?? key?.[3];
    if (name !== undefined) names.push(name);
  }
  return { all: false, names };
}

/** The text of the first parameter (up to the end of the parameter list), or undefined. */
function firstParam(source: string): string | undefined {
  let s = stripComments(source).trim();
  s = s.replace(/^async\b\s*/, '');
  if (s.startsWith('function')) {
    const open = s.indexOf('(');
    if (open < 0) return undefined;
    s = s.slice(open);
  } else if (!s.startsWith('(')) {
    // `x => …` (one plain parameter) or a method `name(…) { … }`.
    const method = /^[\w$]+\s*\(/.exec(s);
    if (method === null) return undefined;
    s = s.slice(method[0].length - 1);
  }
  return s.slice(1).trimStart();
}

/** The inside of the `{ … }` that `text` starts with, or undefined if unbalanced. */
function matchingBody(text: string): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote !== undefined) {
      if (c === '\\') i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') {
      depth--;
      if (depth === 0) return text.slice(1, i);
    }
  }
  return undefined;
}

/** Splits on commas that are not inside brackets or strings. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote !== undefined) {
      if (c === '\\') i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Replaces comments with a space, leaving strings alone: a default value such
 * as `'http://x'` contains `//` but is not a comment.
 */
function stripComments(source: string): string {
  let out = '';
  let quote: string | undefined;
  for (let i = 0; i < source.length; i++) {
    const c = source.charAt(i);
    if (quote !== undefined) {
      out += c;
      if (c === '\\') {
        out += source.charAt(i + 1);
        i++;
      } else if (c === quote) {
        quote = undefined;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
    } else if (c === '/' && source.charAt(i + 1) === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 1;
      out += ' ';
    } else if (c === '/' && source.charAt(i + 1) === '/') {
      const end = source.indexOf('\n', i + 2);
      i = end < 0 ? source.length : end - 1;
      out += ' ';
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * Turns the object given to `test.extend()` into definitions, layered over
 * `parent`. A later definition with the same name replaces the earlier one.
 */
export function defineFixtures(
  parent: FixtureRegistry,
  definitions: Readonly<Record<string, unknown>>,
): FixtureRegistry {
  if (typeof definitions !== 'object' || definitions === null) {
    throw new PrismError({
      code: 'invalid-request',
      message: `test.extend() needs an object of fixtures, but got ${String(definitions)}. Pass for example { db: async (_, use) => use(await openDb()) }.`,
    });
  }
  const out = new Map(parent);
  for (const [name, raw] of Object.entries(definitions)) {
    let value: unknown = raw;
    let options: { scope?: unknown; auto?: unknown; timeoutMs?: unknown } = {};
    if (Array.isArray(raw) && raw.length === 2 && isPlainObject(raw[1])) {
      value = raw[0];
      options = raw[1] as typeof options;
    }
    const scope = options.scope ?? 'test';
    if (scope !== 'test' && scope !== 'worker') {
      throw new PrismError({
        code: 'invalid-request',
        message: `Fixture "${name}" has scope ${JSON.stringify(scope)}. Use { scope: 'test' } (the default) or { scope: 'worker' }.`,
        details: { fixture: name },
      });
    }
    const timeoutMs = options.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)
    ) {
      throw new PrismError({
        code: 'invalid-request',
        message: `Fixture "${name}" has timeoutMs ${String(timeoutMs)}. Pass a finite number of milliseconds >= 0, for example { scope: 'worker', timeoutMs: 60_000 }.`,
        details: { fixture: name },
      });
    }
    const fn = typeof value === 'function' ? (value as FixtureFn) : undefined;
    out.set(name, {
      name,
      scope,
      auto: options.auto === true,
      timeoutMs,
      fn,
      value: fn === undefined ? value : undefined,
      requested: fn === undefined ? NONE : requestedFixtures(fn),
    });
  }
  return out;
}

function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The names a fixture user gets: what it destructures, and with a rest
 * element (`...rest`) every *test* fixture except built-in ones such as
 * `app`. Worker fixtures are only set up when asked for by name (runner.md §3).
 */
function namesFor(registry: FixtureRegistry, requested: Requested): string[] {
  if (!requested.all) return [...requested.names];
  const names = new Set(requested.names);
  for (const def of registry.values()) {
    if (def.scope === 'test' && def.byNameOnly !== true) names.add(def.name);
  }
  return [...names];
}

/**
 * The worker fixtures that the given users need, directly or through test
 * fixtures, plus `auto` worker fixtures. The runner sets these up in their
 * own time-limited step before an attempt or a hook (runner.md §4).
 */
export function workerFixturesFor(
  registry: FixtureRegistry,
  users: readonly Requested[],
  withAutoTestFixtures: boolean,
): FixtureDef[] {
  const out = new Set<FixtureDef>();
  const seen = new Set<FixtureDef>();
  const visit = (def: FixtureDef) => {
    if (seen.has(def)) return;
    seen.add(def);
    if (def.scope === 'worker') {
      out.add(def);
      return;
    }
    for (const name of namesFor(registry, def.requested)) {
      const dep = registry.get(name);
      if (dep !== undefined && dep !== def) visit(dep);
    }
  };
  for (const def of registry.values()) {
    if (def.auto && (def.scope === 'worker' || withAutoTestFixtures)) visit(def);
  }
  for (const user of users) {
    for (const name of namesFor(registry, user)) {
      const def = registry.get(name);
      if (def !== undefined) visit(def);
    }
  }
  return [...out];
}

/**
 * Identity of a worker fixture instance: its function and name, plus the
 * values of the fixtures it uses (runner.md §3). Files that extend `test`
 * with the same shared definitions share a worker fixture, but a `browser`
 * set up with `browserName: 'chromium'` is not reused for `'firefox'`. The
 * tree belongs to one worker pool, so the values it holds as keys are freed
 * with the pool. Test pools live for one attempt and key by definition.
 */
interface KeyNode {
  readonly key: object;
  readonly children: Map<unknown, KeyNode>;
}

class KeyTree {
  private readonly roots = new Map<FixtureFn, Map<string, KeyNode>>();

  keyOf(name: string, fn: FixtureFn, depValues: readonly unknown[]): object {
    let byName = this.roots.get(fn);
    if (byName === undefined) {
      byName = new Map();
      this.roots.set(fn, byName);
    }
    let node: KeyNode | undefined = byName.get(name);
    if (node === undefined) {
      node = { key: {}, children: new Map() };
      byName.set(name, node);
    }
    for (const value of depValues) {
      let child: KeyNode | undefined = node.children.get(value);
      if (child === undefined) {
        child = { key: {}, children: new Map() };
        node.children.set(value, child);
      }
      node = child;
    }
    return node.key;
  }

  clear(): void {
    this.roots.clear();
  }
}

/** A set-up fixture and how to tear it down. */
interface Instance {
  readonly value: unknown;
  readonly teardown: () => Promise<void>;
}

/**
 * Sets up fixtures and tears them down in reverse order. One `FixturePool`
 * holds worker fixtures for the life of a worker; another, per attempt,
 * holds test fixtures and borrows worker fixtures from the first.
 */
export class FixturePool {
  private readonly instances = new Map<object, Promise<Instance>>();
  private readonly order: object[] = [];
  private readonly scope: 'test' | 'worker';
  private readonly info: TestInfo | WorkerInfo;
  private readonly workerPool: FixturePool | undefined;
  /** Set by `teardown()`: a fixture that calls use() after this is released at once. */
  private closed = false;
  /** Value-based instance keys; only the worker pool needs them. */
  private readonly keys = new KeyTree();

  /**
   * @param scope - Which fixtures this pool owns.
   * @param info - Passed as the third argument to fixture functions.
   * @param workerPool - For a test pool: where worker fixtures come from.
   */
  constructor(scope: 'test' | 'worker', info: TestInfo | WorkerInfo, workerPool?: FixturePool) {
    this.scope = scope;
    this.info = info;
    this.workerPool = workerPool;
  }

  /**
   * Sets up what `requested` (plus `auto` fixtures) needs from `registry`
   * and returns the object to pass as first argument: the prepared values,
   * and an error with a hint on reading a fixture that was not asked for.
   */
  async prepare(
    registry: FixtureRegistry,
    requested: Requested,
    user: string,
  ): Promise<Record<string, unknown>> {
    const names = new Set<string>();
    for (const def of registry.values()) {
      if (def.auto && (this.scope === 'test' || def.scope === 'worker')) names.add(def.name);
    }
    for (const name of namesFor(registry, requested)) {
      const def = registry.get(name);
      // With `...rest`, a worker-scope user simply does not get test fixtures.
      if (requested.all && def !== undefined && this.scope === 'worker' && def.scope === 'test') {
        continue;
      }
      names.add(name);
    }
    const values: Record<string, unknown> = {};
    for (const name of names) {
      const def = registry.get(name);
      if (def === undefined) continue; // Not a fixture: a default value or a typo TypeScript reports.
      values[name] = await this.get(def, registry, [user]);
    }
    return guarded(values, registry, user);
  }

  /** Sets up one worker fixture (and what it needs) on its own; see {@link workerFixturesFor}. */
  async setUpWorkerFixture(
    def: FixtureDef,
    registry: FixtureRegistry,
    user: string,
  ): Promise<void> {
    await this.get(def, registry, [user]);
  }

  private async get(def: FixtureDef, registry: FixtureRegistry, chain: string[]): Promise<unknown> {
    if (def.scope === 'test' && this.scope === 'worker') {
      const user = chain[chain.length - 1] ?? 'a worker fixture';
      throw new PrismError({
        code: 'invalid-request',
        message: `Fixture "${def.name}" is a test fixture, but ${user} asks for it. Worker fixtures and beforeAll/afterAll hooks can only use worker fixtures; make "${def.name}" a worker fixture ({ scope: 'worker' }) or use it from a test or beforeEach hook.`,
        details: { fixture: def.name, chain },
      });
    }
    if (def.scope === 'worker' && this.scope === 'test' && this.workerPool !== undefined) {
      return this.workerPool.get(def, registry, chain);
    }
    if (chain.includes(`fixture "${def.name}"`)) {
      const cycle = [...chain.filter((c) => c.startsWith('fixture ')), `fixture "${def.name}"`];
      throw new PrismError({
        code: 'invalid-request',
        message: `Fixtures depend on each other in a cycle: ${cycle.map((c) => c.slice('fixture "'.length, -1)).join(' -> ')}. Break the cycle so that one of them does not ask for the other.`,
        details: { fixture: def.name },
      });
    }
    const fn = def.fn;
    if (fn === undefined) return def.value;
    const inner = [...chain, `fixture "${def.name}"`];
    const deps: Record<string, unknown> = {};
    for (const name of namesFor(registry, def.requested)) {
      if (name === def.name) {
        throw new PrismError({
          code: 'invalid-request',
          message: `Fixture "${name}" asks for itself. Prism v0 cannot pass an overridden fixture's parent value to its override; give the new fixture another name.`,
          details: { fixture: name },
        });
      }
      const dep = registry.get(name);
      if (dep === undefined) continue;
      if (def.requested.all && def.scope === 'worker' && dep.scope === 'test') continue;
      deps[name] = await this.get(dep, registry, inner);
    }
    const key = this.scope === 'worker' ? this.keys.keyOf(def.name, fn, Object.values(deps)) : def;
    let instance = this.instances.get(key);
    if (instance === undefined) {
      const created = this.setUp(def, fn, guarded(deps, registry, `fixture "${def.name}"`), key);
      instance = created;
      this.instances.set(key, created);
      // A failed setup is not cached: the next user tries again.
      created.catch(() => {
        if (this.instances.get(key) === created) this.instances.delete(key);
      });
    }
    return (await instance).value;
  }

  private async setUp(
    def: FixtureDef,
    fn: FixtureFn,
    args: Record<string, unknown>,
    key: object,
  ): Promise<Instance> {
    let used = false;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let provide!: (value: unknown) => void;
    let fail!: (error: unknown) => void;
    const provided = new Promise<unknown>((res, rej) => {
      provide = res;
      fail = rej;
    });
    const use = async (value: unknown): Promise<void> => {
      if (used) {
        throw new PrismError({
          code: 'invalid-request',
          message: `Fixture "${def.name}" called use() twice. Call it exactly once, with the fixture's value.`,
          details: { fixture: def.name },
        });
      }
      used = true;
      provide(value);
      // Too late: the pool was torn down while this fixture was still setting up (its
      // test timed out). Return at once so its teardown code runs and frees what it made.
      if (this.closed) return;
      await released;
    };
    const done = (async () => fn(args, use, this.info))();
    done.then(
      () => {
        if (!used) {
          fail(
            new PrismError({
              code: 'invalid-request',
              message: `Fixture "${def.name}" returned without calling use(). A fixture function must call "await use(value)" once; code after it is the teardown.`,
              details: { fixture: def.name },
            }),
          );
        }
      },
      (error: unknown) => {
        if (!used) fail(error);
      },
    );
    const value = await provided;
    this.order.push(key);
    return {
      value,
      teardown: async () => {
        release();
        await done;
      },
    };
  }

  /** Tears down every fixture this pool set up, newest first. Returns the errors. */
  async teardown(): Promise<unknown[]> {
    this.closed = true;
    const errors: unknown[] = [];
    for (const key of this.order.reverse()) {
      const instance = this.instances.get(key);
      if (instance === undefined) continue;
      try {
        await (await instance).teardown();
      } catch (error) {
        errors.push(error);
      }
    }
    this.order.length = 0;
    this.instances.clear();
    this.keys.clear();
    return errors;
  }
}

/** Wraps fixture values so reading a fixture that was not asked for explains itself. */
function guarded(
  values: Record<string, unknown>,
  registry: FixtureRegistry,
  user: string,
): Record<string, unknown> {
  return new Proxy(values, {
    get(target, key, receiver) {
      if (typeof key === 'string' && !(key in target) && registry.has(key)) {
        if (registry.get(key)?.byNameOnly === true) {
          throw new PrismError({
            code: 'invalid-request',
            message: `Fixture "${key}" was not set up for ${user}: it is a built-in fixture that Prism sets up only when a function names it in the destructuring of its first parameter, never through a rest element or by reading it from a parameter object. Write it as async ({ ${key} }) => … (with a rest element too, if you need one: async ({ ${key}, ...rest }) => …).`,
            details: { fixture: key },
          });
        }
        throw new PrismError({
          code: 'invalid-request',
          message: `Fixture "${key}" was not set up for ${user}: Prism sets up only the fixtures a function destructures in its first parameter (a rest element adds every test fixture, but no worker fixture). Write it as async ({ ${key} }) => … instead of reading it from a parameter object.`,
          details: { fixture: key },
        });
      }
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
}
