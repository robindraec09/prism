import { describe, expect, it } from 'vitest';

import { FixturePool, defineFixtures, requestedFixtures } from './fixtures.js';
import type { TestInfo } from './types.js';

/** A pool for test-scope fixtures, without a worker pool behind it. */
const testPool = () =>
  new FixturePool('test', { title: 't', workerIndex: 0 } as unknown as TestInfo);

describe('requestedFixtures', () => {
  it.each([
    [async ({ a, b }: { a: 1; b: 2 }) => void [a, b], ['a', 'b']],
    [({ a: renamed, b = 2 }: { a: 1; b?: number }) => void [renamed, b], ['a', 'b']],
    [
      async function named({ page }: { page: 1 }) {
        void page;
      },
      ['page'],
    ],
    [({ nested: { deep } }: { nested: { deep: 1 } }) => void deep, ['nested']],
    [({ 'quoted-name': q }: { 'quoted-name': 1 }) => void q, ['quoted-name']],
    [({ a /* comment, b */ }: { a: 1 }) => void a, ['a']],
    [({ a = ',}' }: { a?: string }) => void a, ['a']],
    // `//` inside a string is not a comment.
    [
      ({ baseUrl = 'http://x', db }: { baseUrl?: string; db: 1 }) => void [baseUrl, db],
      ['baseUrl', 'db'],
    ],
    [({ a = '/* not a comment */', b }: { a?: string; b: 1 }) => void [a, b], ['a', 'b']],
    [() => undefined, []],
    [(_: unknown) => undefined, []],
    [(fixtures: Record<string, unknown>) => void fixtures, []],
  ] as const)('reads the names destructured by %s', (fn, names) => {
    expect(requestedFixtures(fn as (...args: never[]) => unknown)).toEqual({
      all: false,
      names,
    });
  });

  it('asks for every fixture with a rest element', () => {
    expect(requestedFixtures(({ a, ...rest }: Record<string, unknown>) => void [a, rest])).toEqual({
      all: true,
      names: ['a'],
    });
  });

  it('reads object methods', () => {
    const holder = {
      method({ x }: { x: number }) {
        return x;
      },
    };
    expect(requestedFixtures(holder.method)).toEqual({ all: false, names: ['x'] });
  });
});

describe('defineFixtures', () => {
  it('normalises functions, values and [fn, options] tuples, and later layers win', () => {
    const base = defineFixtures(new Map(), {
      a: async (_: unknown, use: (v: number) => Promise<void>) => use(1),
      b: 'value',
    });
    const fn = async ({ a }: { a: number }, use: (v: number) => Promise<void>) => use(a);
    const next = defineFixtures(base, { b: [fn, { scope: 'worker', auto: true }] });
    expect(base.get('b')).toMatchObject({
      scope: 'test',
      auto: false,
      fn: undefined,
      value: 'value',
    });
    expect(next.get('b')).toMatchObject({
      scope: 'worker',
      auto: true,
      fn,
      requested: { all: false, names: ['a'] },
    });
    expect(next.get('a')).toBe(base.get('a'));
  });

  it('rejects an unknown scope', () => {
    expect(() =>
      defineFixtures(new Map(), { a: [async () => undefined, { scope: 'suite' }] }),
    ).toThrow(`Fixture "a" has scope "suite". Use { scope: 'test' }`);
  });
});

describe('FixturePool', () => {
  it('sets a fixture up once per pool even when asked for concurrently', async () => {
    let setups = 0;
    const registry = defineFixtures(new Map(), {
      a: async (_: unknown, use: (v: number) => Promise<void>) => {
        setups++;
        await use(setups);
      },
    });
    const pool = testPool();
    const requested = { all: false, names: ['a'] };
    const [x, y] = await Promise.all([
      pool.prepare(registry, requested, 'one'),
      pool.prepare(registry, requested, 'two'),
    ]);
    expect([x?.['a'], y?.['a']]).toEqual([1, 1]);
    expect(setups).toBe(1);
  });

  it('reports a fixture that throws during setup', async () => {
    const registry = defineFixtures(new Map(), {
      a: async () => {
        throw new Error('no database');
      },
    });
    const pool = testPool();
    await expect(pool.prepare(registry, { all: false, names: ['a'] }, 'x')).rejects.toThrow(
      'no database',
    );
  });

  it('does not cache a failed setup: the next user tries again', async () => {
    let calls = 0;
    const registry = defineFixtures(new Map(), {
      flaky: [
        async (_: unknown, use: (v: number) => Promise<void>) => {
          calls++;
          if (calls === 1) throw new Error('first setup fails');
          await use(calls);
        },
        { scope: 'worker' },
      ],
    });
    const pool = new FixturePool('worker', { workerIndex: 0 });
    const requested = { all: false, names: ['flaky'] };
    await expect(pool.prepare(registry, requested, 'x')).rejects.toThrow('first setup fails');
    const second = await pool.prepare(registry, requested, 'y');
    expect(second['flaky']).toBe(2);
    await pool.teardown();
  });

  it('refuses a fixture that calls use() twice', async () => {
    let second: unknown;
    const registry = defineFixtures(new Map(), {
      a: async (_: unknown, use: (v: number) => Promise<void>) => {
        void use(1);
        try {
          await use(2);
        } catch (error) {
          second = error;
        }
      },
    });
    const pool = testPool();
    await pool.prepare(registry, { all: false, names: ['a'] }, 'x');
    expect((second as Error).message).toContain('called use() twice');
    await pool.teardown();
  });

  it('forgets worker fixture identities on teardown, so a new setup starts fresh', async () => {
    let setups = 0;
    const registry = defineFixtures(new Map(), {
      server: [
        async (_: unknown, use: (v: number) => Promise<void>) => {
          setups++;
          await use(setups);
        },
        { scope: 'worker' },
      ],
    });
    const pool = new FixturePool('worker', { workerIndex: 0 });
    const requested = { all: false, names: ['server'] };
    expect((await pool.prepare(registry, requested, 'a'))['server']).toBe(1);
    expect((await pool.prepare(registry, requested, 'b'))['server']).toBe(1);
    await pool.teardown();
    expect((await pool.prepare(registry, requested, 'c'))['server']).toBe(2);
    await pool.teardown();
  });

  it('keys test fixtures by definition, one instance per attempt pool', async () => {
    let setups = 0;
    const fn = async (_: unknown, use: (v: number) => Promise<void>) => {
      setups++;
      await use(setups);
    };
    const one = defineFixtures(new Map(), { item: fn });
    const two = defineFixtures(new Map(), { item: fn });
    const pool = testPool();
    const requested = { all: false, names: ['item'] };
    expect((await pool.prepare(one, requested, 'a'))['item']).toBe(1);
    expect((await pool.prepare(one, requested, 'b'))['item']).toBe(1);
    expect((await pool.prepare(two, requested, 'c'))['item']).toBe(2);
    await pool.teardown();
  });

  it('refuses a fixture that asks for its own name', async () => {
    const registry = defineFixtures(new Map(), {
      a: async ({ a }: { a: number }, use: (v: number) => Promise<void>) => use(a),
    });
    const pool = testPool();
    await expect(pool.prepare(registry, { all: false, names: ['a'] }, 'x')).rejects.toThrow(
      'Fixture "a" asks for itself',
    );
  });
});
