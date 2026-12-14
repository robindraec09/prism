import { describe, expect, it } from 'vitest';

import {
  PrismError,
  SHARED_LAUNCH_OPTIONS,
  checkDriverOptions,
  type Driver,
  type DriverOptionsSchema,
} from '../index.js';
import { checkDriverSchema, closestName } from './schema.js';

const schema: DriverOptionsSchema = {
  executablePath: { type: 'string', example: "executablePath: '/usr/bin/chromium'" },
  args: 'string[]',
  env: 'string-record',
  scale: 'number',
  retain: 'integer',
  sandbox: 'boolean',
  colorScheme: { enum: ['light', 'dark'] },
  extra: 'any',
  viewport: {
    type: {
      object: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
    nullable: true,
    example: 'viewport: { width: 1280, height: 720 }',
  },
};

function driverWith(options: DriverOptionsSchema | undefined): Driver<never> {
  return {
    name: '@acme/fake',
    platforms: ['web'],
    ...(options === undefined ? {} : { options }),
    launch: () => Promise.reject(new Error('not launched')),
  };
}

const fake = driverWith(schema);

function error(fn: () => unknown): PrismError {
  try {
    fn();
  } catch (e) {
    if (e instanceof PrismError) return e;
    throw e;
  }
  throw new Error('did not throw');
}

describe('closestName', () => {
  it('suggests by edit distance without case, or by the first four letters', () => {
    expect(closestName('headles', ['headless', 'device'])).toBe('headless');
    expect(closestName('executablepath', ['executablePath'])).toBe('executablePath');
    expect(closestName('viewportSize', ['viewport'])).toBe('viewport');
    expect(closestName('viewportSize', ['viewport'], { prefix: false })).toBeUndefined();
    expect(closestName('zzz', ['headless'])).toBeUndefined();
    expect(closestName('web', ['web'])).toBeUndefined();
  });
});

describe('checkDriverOptions', () => {
  it('accepts declared options of the declared types, and the shared options of every driver', () => {
    const options = {
      platform: 'web',
      baseUrl: 'http://localhost:3000',
      headless: true,
      device: 'x',
      timeoutMs: 1,
      app: { id: 'a' },
      api: {},
      signal: new AbortController().signal,
      executablePath: '/usr/bin/chromium',
      args: ['--lang=de'],
      env: { TZ: 'UTC' },
      scale: 1.5,
      retain: 4,
      sandbox: false,
      colorScheme: 'dark',
      extra: () => 1,
      viewport: { width: 390, height: 844 },
      unset: undefined,
    };
    expect(checkDriverOptions(options, fake)).toBe(options);
    expect(checkDriverOptions({ viewport: null }, fake)).toEqual({ viewport: null });
    expect([...SHARED_LAUNCH_OPTIONS].sort()).toEqual([
      'api',
      'app',
      'baseUrl',
      'device',
      'headless',
      'platform',
      'signal',
      'timeoutMs',
    ]);
  });

  it('passes every key through for a driver without a schema (third-party drivers keep working)', () => {
    const options = { headles: true, anything: { goes: 1 } };
    expect(checkDriverOptions(options, driverWith(undefined), { name: 'use' })).toBe(options);
  });

  it('rejects an unknown key with the closest name, the driver, and the options it takes', () => {
    const e = error(() =>
      checkDriverOptions({ headles: true }, fake, { name: 'launch() options', platform: 'web' }),
    );
    expect(e.code).toBe('invalid-request');
    expect(e.retryable).toBe(false);
    expect(e.message).toBe(
      'launch() options.headles is not an option of platform "web" (@acme/fake). Did you mean "headless"? ' +
        'Options of @acme/fake: executablePath, args, env, scale, retain, sandbox, colorScheme, extra, viewport; ' +
        'options of every platform: api, app, baseUrl, device, headless, platform, signal, timeoutMs.',
    );
    expect(e.details).toEqual({
      param: 'launch() options.headles',
      option: 'headles',
      driver: '@acme/fake',
      platform: 'web',
    });
    expect(error(() => checkDriverOptions({ executablepath: '/x' }, fake)).message).toMatch(
      /^options\.executablepath is not an option of @acme\/fake\. Did you mean "executablePath"\?/,
    );
    // No suggestion when nothing is close; Object.prototype names are not options either.
    expect(error(() => checkDriverOptions({ zzz: 1 }, fake)).message).toMatch(
      /^options\.zzz is not an option of @acme\/fake\. Options of/,
    );
    expect(() => checkDriverOptions({ toString: 'x' }, fake)).toThrow(/options\.toString is not/);
  });

  it('names the expected type and an example for a wrong type, never the value', () => {
    const cases: [Record<string, unknown>, string][] = [
      [
        { executablePath: 's3cret-token-path'.length },
        "options.executablePath must be a string, but got a whole number. For example: executablePath: '/usr/bin/chromium'.",
      ],
      [
        { args: '--lang=de' },
        "options.args must be an array of strings, but got a string. For example: args: ['…'].",
      ],
      [
        { args: ['a', 1] },
        "options.args must be an array of strings, but got an array with an item that is not a string. For example: args: ['…'].",
      ],
      [
        { env: { API_TOKEN: 1234 } },
        "options.env must be an object of strings, but got an object with a value that is not a string. For example: env: { NAME: 'value' }.",
      ],
      [{ scale: Number.NaN }, 'options.scale must be a finite number, but got a number.'],
      [{ retain: 1.5 }, 'options.retain must be a whole number, but got a number.'],
      [
        { sandbox: 'yes' },
        'options.sandbox must be true or false, but got a string. For example: sandbox: true.',
      ],
      [
        { colorScheme: 'sepia-s3cret' },
        'options.colorScheme must be one of "light", "dark", but got a string. For example: colorScheme: "light".',
      ],
      [
        { viewport: 'big' },
        'options.viewport must be an object or null, but got a string. For example: viewport: { width: 1280, height: 720 }.',
      ],
      [
        { viewport: { width: 1.5, height: 1 } },
        'options.viewport.width must be a whole number, but got a number. For example: viewport: { width: 1280, height: 720 }.',
      ],
      [
        { viewport: { width: 1 } },
        'options.viewport.height is required. For example: viewport: { width: 1280, height: 720 }.',
      ],
      [
        { viewport: { widht: 1, height: 1 } },
        'options.viewport.widht is not a known key of viewport. Did you mean "width"? Its keys: width, height. For example: viewport: { width: 1280, height: 720 }.',
      ],
    ];
    for (const [options, message] of cases) {
      const e = error(() => checkDriverOptions(options, fake));
      expect(e.message).toBe(message);
      expect(e.message).not.toContain('s3cret');
      expect(e.code).toBe('invalid-request');
    }
  });

  it('adds where the options came from to every error', () => {
    const source = 'It comes from the launch defaults.';
    expect(error(() => checkDriverOptions({ headles: 1 }, fake, { source })).message).toContain(
      `Did you mean "headless"? ${source} Options of`,
    );
    expect(error(() => checkDriverOptions({ sandbox: 1 }, fake, { source })).message).toBe(
      `options.sandbox must be true or false, but got a whole number. For example: sandbox: true. ${source}`,
    );
  });

  it('lenient (defaults without a platform): leaves out other drivers’ keys, still rejects typos and wrong types', () => {
    const options = {
      headless: true,
      sandbox: true,
      deviceName: 'Pixel 8',
      orientation: 'portrait',
    };
    const kept = checkDriverOptions(options, fake, { name: 'use', lenient: true });
    expect(kept).toEqual({ headless: true, sandbox: true });
    expect(options).toHaveProperty('deviceName'); // the input is not changed
    // Nothing left out: the same object.
    const all = { headless: true };
    expect(checkDriverOptions(all, fake, { lenient: true })).toBe(all);

    expect(
      error(() => checkDriverOptions({ headles: true }, fake, { name: 'use', lenient: true }))
        .message,
    ).toMatch(
      /^use\.headles is not an option of @acme\/fake\. Did you mean "headless"\? Launch defaults without a platform may hold options of other drivers, which this launch leaves out, but "headles" is so close to "headless" that it looks like a typo\. Fix it, or name the platform in the defaults\./,
    );
    expect(() => checkDriverOptions({ sandbox: 'no' }, fake, { lenient: true })).toThrow(
      /must be true or false/,
    );
  });
});

describe('checkDriverSchema', () => {
  it('rejects shared option names, unknown types and empty enums, naming the driver', () => {
    const bad: [unknown, string][] = [
      [{ headless: 'boolean' }, '"headless" is a shared option that core checks for every driver'],
      [{ size: 'float' }, '"size" has an unknown type "float"'],
      [{ mode: { enum: [] } }, '"mode" must list at least one string, number or boolean in enum'],
      [{ mode: { enum: [{}] } }, '"mode" must list at least one'],
      [{ size: { object: { w: 'wide' } } }, '"size.w" has an unknown type "wide"'],
      [{ size: 42 }, '"size" must be a type name, { enum: [...] }'],
      ['string', 'options must be an object of option types'],
    ];
    for (const [options, problem] of bad) {
      const e = error(() =>
        checkDriverSchema({ name: '@acme/bad', options: options as DriverOptionsSchema }),
      );
      expect(e.code).toBe('invalid-request');
      expect(e.message).toContain(
        `The driver @acme/bad declares invalid launch options: ${problem}`,
      );
    }
    // A shared name is allowed inside a nested object.
    expect(() =>
      checkDriverSchema({ name: 'ok', options: { proxy: { object: { headless: 'boolean' } } } }),
    ).not.toThrow();
  });
});
