import { describe, expect, it, vi } from 'vitest';

import {
  PrismError,
  SHARED_LAUNCH_OPTIONS,
  checkDriverOptions,
  type Driver,
  type DriverOptionsSchema,
} from '../index.js';
import { checkDriverOptionsWith, checkDriverSchema, closestName } from './schema.js';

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

  it('breaks ties by the longest common prefix', () => {
    // appId is two edits from both; it shares three letters with app, two with api.
    expect(closestName('appId', ['api', 'app'])).toBe('app');
    expect(closestName('appId', ['app', 'api'])).toBe('app');
    expect(closestName('headles', ['headless', 'deadless'])).toBe('headless');
  });

  it('takes a threshold that depends on the names', () => {
    const byLength = (a: string, b: string): number => (Math.max(a.length, b.length) <= 6 ? 1 : 2);
    expect(closestName('arch', ['args'], { maxDistance: byLength, prefix: false })).toBeUndefined();
    expect(closestName('arg', ['args'], { maxDistance: byLength, prefix: false })).toBe('args');
    expect(closestName('viewprot', ['viewport'], { maxDistance: byLength, prefix: false })).toBe(
      'viewport',
    );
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

  it("takes only the public settings: lenient mode is the runner's", () => {
    // A JavaScript caller passing the runner's settings still gets a strict check.
    const settings = { name: 'use', lenient: true, keepUnknown: true } as object;
    expect(() => checkDriverOptions({ avd: 'x' }, fake, settings)).toThrow(
      'use.avd is not an option of @acme/fake.',
    );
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
        { env: { HOME: '/home/me', API_TOKEN: 1234 } },
        "options.env.API_TOKEN must be a string, but got a whole number. For example: env: { NAME: 'value' }.",
      ],
      [
        { env: ['a'] },
        "options.env must be an object of strings, but got an array. For example: env: { NAME: 'value' }.",
      ],
      [
        { env: { N: null } },
        "options.env.N must be a string, but got null. For example: env: { NAME: 'value' }.",
      ],
      [
        { scale: Number.NaN },
        'options.scale must be a finite number, but got a number that is not finite.',
      ],
      [
        { scale: Number.NEGATIVE_INFINITY },
        'options.scale must be a finite number, but got a number that is not finite.',
      ],
      [
        { retain: Number.POSITIVE_INFINITY },
        'options.retain must be a whole number, but got a number that is not finite.',
      ],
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
    // The options list comes first, the (long) source last.
    expect(error(() => checkDriverOptions({ headles: 1 }, fake, { source })).message).toMatch(
      /^options\.headles is not an option of @acme\/fake\. Did you mean "headless"\? Options of @acme\/fake: .*; options of every platform: .*timeoutMs\. It comes from the launch defaults\.$/,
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
    const kept = checkDriverOptionsWith(options, fake, { name: 'use', lenient: true });
    expect(kept).toEqual({ headless: true, sandbox: true });
    expect(options).toHaveProperty('deviceName'); // the input is not changed
    // Nothing left out: the same object.
    const all = { headless: true };
    expect(checkDriverOptionsWith(all, fake, { lenient: true })).toBe(all);

    expect(
      error(() => checkDriverOptionsWith({ headles: true }, fake, { name: 'use', lenient: true }))
        .message,
    ).toMatch(
      /^use\.headles is not an option of @acme\/fake\. Did you mean "headless"\? Options of @acme\/fake: .*timeoutMs\. Launch defaults without a platform may hold options of other drivers, which this launch leaves out, but this key looks like a typo, so it is not left out\. Fix it, or name the platform in the defaults\.$/,
    );
    expect(() => checkDriverOptionsWith({ sandbox: 'no' }, fake, { lenient: true })).toThrow(
      /must be true or false/,
    );
  });

  it('lenient: keys of other drivers are left out, even short ones near a shared or declared name (§9.3)', () => {
    // Chromium-like schema: args, env, viewport, …; and keys Android or iOS drivers might take.
    const others = {
      avd: 'Pixel_7',
      apk: 'app.apk',
      abi: 'x86_64',
      adb: '/opt/adb',
      apps: ['a'],
      arch: 'arm64',
      deviceId: 'emulator-5554',
      appId: 'com.acme',
      udid: 'X',
    };
    const options = { headless: true, args: ['--lang=de'], ...others };
    expect(checkDriverOptionsWith(options, fake, { name: 'use', lenient: true })).toEqual({
      headless: true,
      args: ['--lang=de'],
    });
    // The same keys are rejected outside lenient mode (call keys, use with a platform).
    for (const key of Object.keys(others)) {
      expect(() => checkDriverOptionsWith({ [key]: 1 }, fake)).toThrow(
        `options.${key} is not an option of @acme/fake.`,
      );
    }
  });

  it('lenient: rejects typos of declared names and of baseUrl, headless, platform, timeoutMs', () => {
    const typos: [string, string][] = [
      ['headles', 'headless'],
      ['hedless', 'headless'],
      ['viewprot', 'viewport'],
      ['viewPort', 'viewport'],
      ['baseURL', 'baseUrl'],
      ['baseurl', 'baseUrl'],
      ['timeoutMS', 'timeoutMs'],
      ['timeout', 'timeoutMs'],
      ['platfrom', 'platform'],
      ['arg', 'args'],
      ['executablepath', 'executablePath'],
    ];
    for (const [key, guess] of typos) {
      expect(() =>
        checkDriverOptionsWith({ [key]: 1 }, fake, { name: 'use', lenient: true }),
      ).toThrow(`use.${key} is not an option of @acme/fake. Did you mean "${guess}"?`);
    }
  });

  it('lenient: a key another known driver declares is never a typo', () => {
    // `viewPort` would be a typo of viewport, unless a loaded driver declares it.
    const options = { viewPort: { w: 1 } };
    expect(
      checkDriverOptionsWith(options, fake, { lenient: true, declaredElsewhere: ['viewPort'] }),
    ).toEqual({});
    // Strict mode ignores declaredElsewhere.
    expect(() =>
      checkDriverOptionsWith(options, fake, { declaredElsewhere: ['viewPort'] }),
    ).toThrow('Did you mean "viewport"?');
  });

  it('keepUnknown (host check): rejects near misses only, keeps other unknown keys unchecked', () => {
    const settings = { name: 'use', platform: 'web', lenient: true, keepUnknown: true } as const;
    // A key another driver for the platform may take (a Firefox plugin) is kept, not dropped.
    const options = { firefoxPrefs: { a: 1 }, avd: 'Pixel_7', headless: true };
    expect(checkDriverOptionsWith(options, fake, settings)).toBe(options);
    // A near miss is still a typo; the did-you-mean says so, once, before the source.
    const nearMiss = error(() =>
      checkDriverOptionsWith({ headles: true }, fake, { ...settings, source: 'Checked early.' }),
    ).message;
    expect(nearMiss).toMatch(
      /^use\.headles is not an option of platform "web" \(@acme\/fake\)\. Did you mean "headless"\? Options of @acme\/fake: .*timeoutMs\. Checked early\.$/,
    );
    expect(nearMiss).not.toContain('typo');
    // Declared keys are still type-checked.
    expect(() => checkDriverOptionsWith({ sandbox: 'no' }, fake, settings)).toThrow(
      'use.sandbox must be true or false, but got a string.',
    );
    // Nothing is traced: the key is not left out.
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = process.env['PRISM_DEBUG'];
    try {
      process.env['PRISM_DEBUG'] = '1';
      checkDriverOptionsWith({ avd: 'x' }, fake, settings);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      if (before === undefined) delete process.env['PRISM_DEBUG'];
      else process.env['PRISM_DEBUG'] = before;
    }
    // Without lenient, keepUnknown does nothing: strict as usual.
    expect(() => checkDriverOptionsWith({ avd: 'x' }, fake, { keepUnknown: true })).toThrow(
      'options.avd is not an option of @acme/fake.',
    );
  });

  it('context: lists and suggests only the shared options valid where the options come from', () => {
    const config = error(() => checkDriverOptionsWith({ signl: 1 }, fake, { context: 'config' }));
    expect(config.message).toContain(
      'options of every platform: api, app, baseUrl, device, headless, platform, timeoutMs.',
    );
    expect(config.message).not.toContain('Did you mean "signal"');
    const call = error(() => checkDriverOptionsWith({ apii: 1 }, fake, { context: 'launch' }));
    expect(call.message).toContain(
      'options of every platform: app, baseUrl, device, headless, platform, signal, timeoutMs.',
    );
    expect(call.message).not.toContain('Did you mean "api"');
  });

  it('lenient: traces a left-out key under PRISM_DEBUG=1 only, without its value', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = process.env['PRISM_DEBUG'];
    try {
      delete process.env['PRISM_DEBUG'];
      checkDriverOptionsWith({ avd: 's3cret' }, fake, { name: 'use', lenient: true });
      expect(write).not.toHaveBeenCalled();
      process.env['PRISM_DEBUG'] = '1';
      checkDriverOptionsWith({ avd: 's3cret' }, fake, { name: 'use', lenient: true });
      expect(write).toHaveBeenCalledTimes(1);
      const text = String(write.mock.calls[0]?.[0]);
      expect(text).toBe(
        'prism: use.avd is left out of this launch: @acme/fake does not declare it, and launch defaults without a platform may hold options of other drivers (launch.md §9.3).\n',
      );
    } finally {
      write.mockRestore();
      if (before === undefined) delete process.env['PRISM_DEBUG'];
      else process.env['PRISM_DEBUG'] = before;
    }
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
      [
        { size: { type: 'integer', default: 1 } },
        '"size" has an unknown key "default"; a spec takes only type, nullable, required and example',
      ],
      [{ size: { type: 'integer', nullable: 'yes' } }, '"size" must have nullable: true or false'],
      [{ size: { type: 'integer', required: 1 } }, '"size" must have required: true or false'],
      [{ size: { type: 'integer', example: 1 } }, '"size" must have an example that is a string'],
      [
        { mode: { enum: ['a'], object: {} } },
        '"mode" must be either { enum: [...] } or { object: {...} }, with no other keys',
      ],
      [
        { mode: { enum: ['a'], nullable: true } },
        '"mode" must be either { enum: [...] } or { object: {...} }, with no other keys',
      ],
      [{ mode: { enum: 'a' } }, '"mode" must list at least one'],
      [{ size: { type: { type: 'integer' } } }, '"size" must be a type name'],
      [
        { size: { object: { w: { type: 'integer', min: 0 } } } },
        '"size.w" has an unknown key "min"',
      ],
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

  it('freezes a valid schema, so a change after the first check cannot skip it', () => {
    const options: Record<string, unknown> = {
      size: { type: { object: { w: 'integer' } } },
      mode: { enum: ['a', 'b'] },
    };
    const driver = { name: '@acme/frozen', options: options as DriverOptionsSchema };
    checkDriverSchema(driver);
    expect(Object.isFrozen(options)).toBe(true);
    expect(() => {
      options['headless'] = 'boolean';
    }).toThrow(TypeError);
    const mode = options['mode'] as { enum: string[] };
    expect(() => mode.enum.push('c')).toThrow(TypeError);
    // An invalid schema is not frozen: the driver author fixes it.
    const bad: Record<string, unknown> = { size: 'float' };
    expect(() =>
      checkDriverSchema({ name: '@acme/bad', options: bad as DriverOptionsSchema }),
    ).toThrow();
    expect(Object.isFrozen(bad)).toBe(false);
  });
});
