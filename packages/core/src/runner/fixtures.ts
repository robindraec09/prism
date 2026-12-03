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
  /** A fixture function, or `undefined` for a constant `value`. */
  readonly fn: FixtureFn | undefined;
  readonly value: unknown;
  readonly requested: Requested;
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

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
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
      message: `test.extend() needs an object of fixtures, but got ${String(definitions)}. Pass for example { db: async ({}, use) => use(await openDb()) }.`,
    });
  }
  const out = new Map(parent);
  for (const [name, raw] of Object.entries(definitions)) {
    let value: unknown = raw;
    let options: { scope?: unknown; auto?: unknown } = {};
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
    const fn = typeof value === 'function' ? (value as FixtureFn) : undefined;
    out.set(name, {
      name,
      scope,
      auto: options.auto === true,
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

/** Identity of fixture instances: the function and name, so files that extend `test` with the same shared definitions share worker fixtures. */
const keys = new WeakMap<FixtureFn, Map<string, object>>();

function keyOf(def: FixtureDef): object {
  if (def.fn === undefined) return def;
  let byName = keys.get(def.fn);
  if (byName === undefined) {
    byName = new Map();
    keys.set(def.fn, byName);
  }
  let key = byName.get(def.name);
  if (key === undefined) {
    key = {};
    byName.set(def.name, key);
  }
  return key;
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
    const wanted = requested.all ? [...registry.keys()] : requested.names;
    for (const name of wanted) {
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
    const key = keyOf(def);
    let instance = this.instances.get(key);
    if (instance === undefined) {
      instance = this.setUp(def, registry, [...chain, `fixture "${def.name}"`]);
      this.instances.set(key, instance);
      // Avoid an unhandled rejection; the caller awaits it below.
      instance.catch(() => undefined);
    }
    return (await instance).value;
  }

  private async setUp(
    def: FixtureDef,
    registry: FixtureRegistry,
    chain: string[],
  ): Promise<Instance> {
    const fn = def.fn;
    if (fn === undefined) return { value: def.value, teardown: async () => undefined };
    const deps: Record<string, unknown> = {};
    const wanted = def.requested.all ? [...registry.keys()] : def.requested.names;
    for (const name of wanted) {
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
      deps[name] = await this.get(dep, registry, chain);
    }
    const args = guarded(deps, registry, `fixture "${def.name}"`);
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
    this.order.push(keyOf(def));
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
        throw new PrismError({
          code: 'invalid-request',
          message: `Fixture "${key}" was not set up for ${user}: Prism sets up only the fixtures a function destructures in its first parameter. Write it as async ({ ${key} }) => … instead of reading it from a parameter object.`,
          details: { fixture: key },
        });
      }
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
}
