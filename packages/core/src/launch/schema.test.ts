import { describe, expect, it, vi } from 'vitest';

import {
  PrismError,
  SHARED_LAUNCH_OPTIONS,
  checkDriverOptions,
  type Driver,
  type DriverOptionsSchema,
  type DriverOptionsSchemaFor,
} from '../index.js';
import {
  appKeyNearMiss,
  checkDriverOptionsWith,
  checkDriverSchema,
  closestName,
} from './schema.js';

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

  it('app: type-checks the keys a schema adds, rejects other keys but in lenient mode (§9.1)', () => {
    const ios = driverWith({
      app: { type: { object: { path: 'string', launchArgs: 'string[]' } } },
      noReset: 'boolean',
    });
    const app = { id: 'x', activity: undefined, path: './Shop.app', launchArgs: ['-a'] };
    expect(checkDriverOptions({ app }, ios)).toEqual({ app });
    // app is not listed as one of the driver's own options.
    expect(error(() => checkDriverOptions({ noRest: true }, ios)).message).toContain(
      'Options of @acme/fake: noReset;',
    );
    expect(error(() => checkDriverOptions({ app: { id: 'x', path: 1 } }, ios)).message).toBe(
      'options.app.path must be a string, but got a whole number.',
    );
    const typo = error(() =>
      checkDriverOptions({ app: { id: 'x', launchArg: [] } }, ios, { platform: 'ios' }),
    );
    expect(typo.message).toBe(
      'options.app.launchArg is not a key of app for platform "ios" (@acme/fake). Did you mean "launchArgs"? Keys of app: id, activity, args, env; @acme/fake adds path, launchArgs.',
    );
    expect(typo.details).toEqual({
      param: 'options.app.launchArg',
      option: 'app.launchArg',
      driver: '@acme/fake',
      platform: 'ios',
    });
    // A schema without an app entry adds none; core's keys are not checked here (checkLaunchOptions does).
    expect(error(() => checkDriverOptions({ app: { id: 'x', path: 'p' } }, fake)).message).toBe(
      'options.app.path is not a key of app for @acme/fake. Keys of app: id, activity, args, env; @acme/fake adds none.',
    );
    expect(checkDriverOptions({ app: { id: 1, args: 'x' } }, fake)).toBeDefined();
    // Lenient: another driver's app key is left out (a copy), a near miss is still rejected.
    const shared = { headless: true, app: { id: 'x', path: './Shop.app', bundle: 'b' } };
    const kept = checkDriverOptionsWith(shared, fake, { name: 'use', lenient: true });
    expect(kept).toEqual({ headless: true, app: { id: 'x' } });
    expect(shared.app).toEqual({ id: 'x', path: './Shop.app', bundle: 'b' });
    expect(() =>
      checkDriverOptionsWith({ app: { id: 'x', pth: 'p' } }, ios, { name: 'use', lenient: true }),
    ).toThrow('use.app.pth is not a key of app for @acme/fake. Did you mean "path"?');
    // A key another loaded driver adds to app is never a near miss.
    expect(
      checkDriverOptionsWith({ app: { id: 'x', pth: 'p' } }, ios, {
        lenient: true,
        declaredElsewhere: ['app.pth'],
      }),
    ).toEqual({ app: { id: 'x' } });
    // keepUnknown (host check): kept unchecked, the same object.
    const host = { app: { id: 'x', bundle: 'b' } };
    expect(checkDriverOptionsWith(host, ios, { lenient: true, keepUnknown: true })).toBe(host);
    expect(() =>
      checkDriverOptionsWith({ app: { id: 'x', pth: 'p' } }, ios, {
        lenient: true,
        keepUnknown: true,
        source: 'Checked early.',
      }),
    ).toThrow(/Did you mean "path"\? .*adds path, launchArgs\. Checked early\.$/);
    // A driver without a schema accepts every app key.
    expect(checkDriverOptions({ app: { id: 'x', path: 'p' } }, driverWith(undefined))).toEqual({
      app: { id: 'x', path: 'p' },
    });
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
      [
        { app: 'any' },
        '"app" must be { object: {...} } (or a spec with that type): a schema may only add keys to app',
      ],
      [{ app: { enum: ['a'] } }, '"app" must be { object: {...} }'],
      [
        { app: { type: { object: { path: 'string' } }, nullable: true } },
        '"app" must not be nullable',
      ],
      [
        { app: { object: { activity: 'string' } } },
        '"app.activity" is a key of app that core checks for every driver (id, activity, args, env)',
      ],
      [
        { app: { object: { envs: 'string-record' } } },
        '"app.envs" is too close to app.env, which core checks for every driver: core takes it for a typo. Choose another name',
      ],
      [
        { app: { object: { path: { type: 'string', required: true } } } },
        '"app.path" must not be required',
      ],
      [{ app: { object: { path: 'path' } } }, '"app.path" has an unknown type "path"'],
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
    // app may add keys; other shared names cannot be declared.
    expect(() =>
      checkDriverSchema({
        name: 'ok',
        options: {
          app: { type: { object: { path: 'string' } }, example: "app: { id, path: 'p' }" },
        },
      }),
    ).not.toThrow();
    expect(
      error(() => checkDriverSchema({ name: '@acme/bad', options: { device: 'string' } })).message,
    ).toContain(
      'so it must not be declared; only app may be, as { object: {...} }, to add keys to app',
    );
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

  it('freezes nested types even when the author froze the top level', () => {
    const size = { type: { object: { w: 'integer' } } };
    const mode = { enum: ['a', 'b'] };
    const options = Object.freeze({ size, mode });
    checkDriverSchema({ name: '@acme/shallow', options: options as DriverOptionsSchema });
    expect(Object.isFrozen(size)).toBe(true);
    expect(Object.isFrozen(size.type.object)).toBe(true);
    expect(Object.isFrozen(mode.enum)).toBe(true);
    expect(() => mode.enum.push('c')).toThrow(TypeError);
    // A value reached twice, or frozen already, is walked once without looping.
    const shared = Object.freeze({ object: { w: 'integer' } });
    const twice = { a: { type: shared }, b: { type: shared } };
    checkDriverSchema({ name: '@acme/twice', options: twice as DriverOptionsSchema });
    expect(Object.isFrozen(shared.object)).toBe(true);
  });
});

describe('appKeyNearMiss', () => {
  it("takes the typo rule of §9.3 over core's app keys", () => {
    expect(appKeyNearMiss('actvity')).toBe('activity');
    expect(appKeyNearMiss('ID')).toBe('id');
    expect(appKeyNearMiss('envs')).toBe('env');
    expect(appKeyNearMiss('argz')).toBe('args');
    // Not near: names other drivers' app may take.
    for (const key of ['id', 'path', 'bundle', 'bundleId', 'launchArgs', 'url', 'apk']) {
      expect(appKeyNearMiss(key)).toBeUndefined();
    }
  });
});

describe('DriverOptionsSchemaFor', () => {
  it("keeps a schema's keys in step with the driver's options type", () => {
    interface Options {
      readonly executablePath?: string;
      readonly retain?: number;
      readonly headless?: boolean;
    }
    const options: DriverOptionsSchemaFor<Options> = {
      executablePath: 'string',
      retain: 'integer',
      app: { object: { path: 'string' } },
    };
    // @ts-expect-error retain is missing.
    const missing: DriverOptionsSchemaFor<Options> = { executablePath: 'string' };
    const extra: DriverOptionsSchemaFor<Options> = {
      executablePath: 'string',
      retain: 'integer',
      // @ts-expect-error an option that is not in Options.
      colour: 'string',
    };
    const schema: DriverOptionsSchema = options;
    expect(() => checkDriverSchema({ name: 'ok', options: schema })).not.toThrow();
    expect([missing, extra]).toHaveLength(2);
  });
});
