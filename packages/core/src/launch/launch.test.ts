import { afterEach, beforeEach, describe, expect as vexpect, it, vi } from 'vitest';

import {
  PrismError,
  by,
  checkLaunchOptions,
  createApp,
  expect,
  getLaunchDefaults,
  launch,
  maskSecrets,
  registerDriver,
  registeredDrivers,
  replaceBuiltinDriver,
  resolveDriver,
  setLaunchDefaults,
  type Driver,
  type DriverLaunchOptions,
  type DriverSession,
  type CallOptions,
  type Screenshot,
  type SessionCookie,
} from '../index.js';
import {
  fakeSession,
  n,
  payButton,
  rejection,
  screen,
  track,
  type Fake,
} from '../wait/fake-session.test-helper.js';
import { formatTestError, serializeError } from '../runner/serialize.js';
import { clearSecretsForTest, globalSecrets } from '../secrets.js';
import { launchSecrets, mergeLaunchOptions } from './options.js';
import { resetDriverRegistry } from './registry.js';

const pay = by.role('button', { name: 'Pay' });

/** A fake driver that hands out fake sessions and records its launch options. */
function fakeDriver(
  build: () => Fake = () => fakeSession({ platform: 'web' }),
  name = '@acme/fake',
): Driver<{ viewport?: { width: number; height: number } }> & {
  readonly calls: Record<string, unknown>[];
  readonly fakes: Fake[];
} {
  const calls: Record<string, unknown>[] = [];
  const fakes: Fake[] = [];
  return {
    name,
    platforms: ['web'],
    calls,
    fakes,
    launch: async (options) => {
      calls.push({ ...(options ?? {}) });
      const fake = build();
      fakes.push(fake);
      return fake.session;
    },
  };
}

beforeEach(() => {
  resetDriverRegistry();
  setLaunchDefaults({});
});
afterEach(() => {
  resetDriverRegistry();
  setLaunchDefaults({});
  vi.useRealTimers();
});

describe('driver registry', () => {
  it('knows web, chromium, firefox and android out of the box, without importing their packages', () => {
    vexpect(registeredDrivers()).toEqual(['android', 'chromium', 'firefox', 'web']);
  });

  it('registers a driver object, and the returned function restores the previous one', async () => {
    const driver = fakeDriver();
    const restore = registerDriver('fake', driver);
    vexpect(await resolveDriver('fake')).toBe(driver);
    restore();
    vexpect(registeredDrivers()).not.toContain('fake');

    const mine = fakeDriver();
    const undo = registerDriver('web', mine);
    vexpect(await resolveDriver('web')).toBe(mine);
    undo();
    vexpect(registeredDrivers()).toContain('web');
  });

  it('restoring an older registration does not undo a newer one', async () => {
    const first = fakeDriver();
    const second = fakeDriver();
    const undoFirst = registerDriver('fake', first);
    registerDriver('fake', second);
    undoFirst();
    vexpect(await resolveDriver('fake')).toBe(second);
  });

  it('replaceBuiltinDriver replaces only names that still hold the built-in entry', async () => {
    const plugin = fakeDriver(undefined, '@acme/plugin');
    registerDriver('web', plugin); // a plugin imported before prismtest
    const bundled = fakeDriver(undefined, '@prismtest/web');
    vexpect(replaceBuiltinDriver('web', bundled)).toBe(false);
    vexpect(replaceBuiltinDriver('chromium', bundled)).toBe(true);
    vexpect(replaceBuiltinDriver('fake', bundled)).toBe(false);
    vexpect(await resolveDriver('web')).toBe(plugin);
    vexpect(await resolveDriver('chromium')).toBe(bundled);
    vexpect(registeredDrivers()).not.toContain('fake');
    // A replaced built-in is still core's default: a second copy of prismtest may update it.
    const again = fakeDriver();
    vexpect(replaceBuiltinDriver('chromium', again)).toBe(true);
    vexpect(await resolveDriver('chromium')).toBe(again);
    vexpect(() => replaceBuiltinDriver('android', {} as never)).toThrow(
      'replaceBuiltinDriver("android") needs a Driver',
    ); // Like registerDriver, a driver object's options schema is checked here.
    vexpect(() =>
      replaceBuiltinDriver('android', {
        ...fakeDriver(undefined, '@acme/bad'),
        options: { size: 'float' },
      } as never),
    ).toThrow(
      'The driver @acme/bad declares invalid launch options: "size" has an unknown type "float"',
    );
  });

  it('rejects bad names and sources with what to pass instead', () => {
    vexpect(() => registerDriver('Web', fakeDriver())).toThrow(/lower-case name/);
    vexpect(() => registerDriver('', fakeDriver())).toThrow(/lower-case name/);
    vexpect(() => registerDriver('x', {} as never)).toThrow(
      'registerDriver("x") needs a Driver ({ name, platforms, launch }) or a package ({ packageName, exportName, importModule? }).',
    );
  });

  it('imports a driver package once, on first use, and takes the named export', async () => {
    const driver = fakeDriver();
    const importModule = vi.fn(async () => ({ firefox: driver }));
    registerDriver('firefox', {
      packageName: '@acme/firefox',
      exportName: 'firefox',
      importModule,
    });
    vexpect(importModule).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([resolveDriver('firefox'), resolveDriver('firefox')]);
    vexpect(a).toBe(driver);
    vexpect(b).toBe(driver);
    vexpect(importModule).toHaveBeenCalledTimes(1);
  });

  it('says how to install a missing package, and tries again on the next call', async () => {
    const missing = Object.assign(
      new Error("Cannot find package '@acme/firefox' imported from x"),
      {
        code: 'ERR_MODULE_NOT_FOUND',
      },
    );
    const driver = fakeDriver();
    const importModule = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(missing)
      .mockResolvedValueOnce({ firefox: driver });
    registerDriver('firefox', {
      packageName: '@acme/firefox',
      exportName: 'firefox',
      importModule,
    });
    const error = await rejection(resolveDriver('firefox'));
    vexpect(error.code).toBe('unsupported');
    vexpect(error.message).toContain(
      'Platform "firefox" needs the package @acme/firefox, which is not installed',
    );
    vexpect(error.message).toContain('npm install --save-dev @acme/firefox');
    vexpect(error.details).toMatchObject({ platform: 'firefox', package: '@acme/firefox' });
    vexpect(await resolveDriver('firefox')).toBe(driver);
  });

  it('reports other load errors and a missing export as such', async () => {
    registerDriver('broken', {
      packageName: '@acme/broken',
      exportName: 'broken',
      importModule: async () => {
        throw new SyntaxError('Unexpected token');
      },
    });
    vexpect((await rejection(resolveDriver('broken'))).message).toBe(
      'Could not load @acme/broken for platform "broken": Unexpected token',
    );
    registerDriver('empty', {
      packageName: '@acme/empty',
      exportName: 'driver',
      importModule: async () => ({ driver: 42 }),
    });
    const error = await rejection(resolveDriver('empty'));
    vexpect(error.code).toBe('unsupported');
    vexpect(error.message).toMatch(/^@acme\/empty does not export a driver named "driver"/);
  });

  it('the built-in android entry explains that @prismtest/android has no driver yet', async () => {
    registerDriver('android', {
      packageName: '@prismtest/android',
      exportName: 'android',
      importModule: async () => ({ resolveAdbPath: () => 'adb' }),
    });
    const error = await rejection(launch({ platform: 'android' }));
    vexpect(error.code).toBe('unsupported');
    vexpect(error.message).toContain('@prismtest/android does not export a driver named "android"');
  });

  it('names the known platforms, and the closest one, for an unknown platform', async () => {
    const error = await rejection(resolveDriver('chrome'));
    vexpect(error.code).toBe('invalid-request');
    vexpect(error.message).toBe(
      'No driver is registered for platform "chrome". Did you mean "chromium"? Known platforms: android, chromium, firefox, web. A plugin adds one with registerDriver("chrome", driver).',
    );
  });
});

describe('launch options', () => {
  it('checks core options and names the option, the value and an example', () => {
    const bad: [unknown, string][] = [
      [
        { headless: 'yes' },
        'use.headless must be true or false, but got "yes". For example: headless: true.',
      ],
      [
        { platform: '' },
        `use.platform must be a non-empty string, but got "". For example: platform: 'web'.`,
      ],
      [
        { baseUrl: '/x' },
        `use.baseUrl must be an absolute http:, https: or file: URL, but got "/x". For example: baseUrl: 'http://localhost:3000'.`,
      ],
      [
        // Parses as a URL with the scheme "localhost:", so URL.canParse alone accepts it.
        { baseUrl: 'localhost:3000' },
        `use.baseUrl must be an absolute http:, https: or file: URL, but got "localhost:3000" (scheme "localhost:"). If it is a host, add the scheme: 'http://localhost:3000'. For example: baseUrl: 'http://localhost:3000'.`,
      ],
      [
        { baseUrl: 'mailto:x' },
        `use.baseUrl must be an absolute http:, https: or file: URL, but got "mailto:x" (scheme "mailto:").`,
      ],
      [
        { baseUrl: 'ws://ada:s3cret-pw@shop.test/' },
        `use.baseUrl must be an absolute http:, https: or file: URL, but got "ws://***@shop.test/" (scheme "ws:"). For example: baseUrl: 'http://localhost:3000'.`,
      ],
      [
        { baseUrl: 'ada:s3cret-pw@shop.test' },
        `use.baseUrl must be an absolute http:, https: or file: URL, but got "***@shop.test" (scheme "ada:"). If it is a host, add the scheme: 'http://***@shop.test'.`,
      ],
      [
        { app: { id: 1 } },
        `use.app.id must be a non-empty string, but got 1. For example: use.app: { id: 'com.example.shop' }.`,
      ],
      [
        { app: { id: 'x', actvity: '.Main' } },
        `use.app.actvity is not a key of app. Did you mean "activity"? Keys of app: id, activity, args, env, and the ones the driver adds. For example: use.app: { id: 'com.example.shop', activity: '.MainActivity' }.`,
      ],
      // A typo of id is reported as a typo, not as a missing id.
      [{ app: { ID: 'x' } }, 'use.app.ID is not a key of app. Did you mean "id"?'],
      [{ app: { id: 'x', envs: {} } }, 'use.app.envs is not a key of app. Did you mean "env"?'],
      [
        { app: { id: 'a', args: [1] } },
        "use.app.args must be an array of strings, but got an array. For example: args: ['--demo'].",
      ],
      [
        { timeoutMs: -1 },
        'use.timeoutMs must be a finite number of milliseconds >= 0, but got -1. Pass for example 5000 for 5 s.',
      ],
      [
        { api: 'http://localhost:3000/api' },
        `use.api must be an object, but got "http://localhost:3000/api". For example: api: { baseUrl: 'http://localhost:3000/api' }.`,
      ],
      [{ api: { onRequest: () => undefined } }, 'use.api.onRequest must be plain data'],
      [
        [],
        `use must be an object, but got an array. For example: { platform: 'web', headless: true }.`,
      ],
    ];
    for (const [value, message] of bad) {
      vexpect(() => checkLaunchOptions(value, 'use', true)).toThrow(message);
    }
    for (const baseUrl of [
      'http://localhost:3000',
      'https://a:b@shop.test/x/',
      'file:///tmp/site/',
    ]) {
      vexpect(() => checkLaunchOptions({ baseUrl }, 'use', true)).not.toThrow();
    }
  });

  it('allows any plain data for driver options in the config, but no code and no signal', () => {
    vexpect(() =>
      checkLaunchOptions(
        {
          platform: 'web',
          viewport: { width: 1, height: 2 },
          args: ['--x'],
          deviceScaleFactor: null,
        },
        'use',
        true,
      ),
    ).not.toThrow();
    vexpect(() => checkLaunchOptions({ onPage: () => 1 }, 'use', true)).toThrow(
      /^use\.onPage must be plain data .* but got a function\. Pass options that need code to launch\(\) in a fixture instead\.$/,
    );
    vexpect(() => checkLaunchOptions({ viewport: { at: new Date() } }, 'use', true)).toThrow(
      /^use\.viewport\.at must be plain data/,
    );
    vexpect(() => checkLaunchOptions({ signal: AbortSignal.abort() }, 'use', true)).toThrow(
      'use.signal cannot be set in the config.',
    );
    // A launch() call may pass anything to its driver, and a signal.
    vexpect(() =>
      checkLaunchOptions({ hook: () => 1, signal: AbortSignal.abort() }, 'launch() options'),
    ).not.toThrow();
    // ...but not `api`, which only the api fixture reads from the config: launch() would drop it.
    vexpect(() =>
      checkLaunchOptions({ api: { baseUrl: 'http://x.test' } }, 'launch() options'),
    ).toThrow(
      /^launch\(\) options\.api configures the api fixture and is only read from prism\.config\.ts/,
    );
  });

  it('merges call options over the defaults, key by key, ignoring undefined', () => {
    vexpect(
      mergeLaunchOptions(
        { platform: 'web', headless: true, viewport: { width: 1, height: 1 } },
        { headless: false, viewport: undefined },
      ),
    ).toEqual({ platform: 'web', headless: false, viewport: { width: 1, height: 1 } });
    vexpect(
      mergeLaunchOptions({ platform: 'web', headless: true }, { platform: 'x' }, false),
    ).toEqual({ platform: 'x' });
  });

  it('keeps the defaults for a platform name that resolves to the same driver', async () => {
    const chromium = fakeDriver();
    // A plugin registers its own copy under `web` only: `chromium` resolves to the same object.
    registerDriver('web', chromium);
    registerDriver('chromium', {
      packageName: '@acme/web',
      exportName: 'chromium',
      importModule: async () => ({ chromium }),
    });
    setLaunchDefaults({ platform: 'web', headless: true, viewport: { width: 1, height: 1 } });
    await launch({ platform: 'chromium' });
    vexpect(chromium.calls).toEqual([{ headless: true, viewport: { width: 1, height: 1 } }]);
  });

  it('drops the defaults when the call names a platform with another driver', async () => {
    const web = fakeDriver();
    const android = fakeDriver(() => fakeSession(), '@acme/android');
    registerDriver('web', web);
    registerDriver('android', android);
    setLaunchDefaults({ platform: 'web', executablePath: '/usr/bin/chrome' });
    await launch({ platform: 'android', device: 'emulator-5554' });
    vexpect(android.calls).toEqual([{ device: 'emulator-5554' }]);
    // A defaults platform whose driver cannot be loaded counts as another driver.
    setLaunchDefaults({ platform: 'nope', executablePath: '/usr/bin/chrome' });
    await launch({ platform: 'android' });
    vexpect(android.calls[1]).toEqual({});
  });

  it('applies defaults without a platform to every launch, driver keys included, for a driver without an options schema', async () => {
    const android = fakeDriver(() => fakeSession(), '@acme/android');
    registerDriver('android', android);
    setLaunchDefaults({ headless: true, viewport: { width: 1, height: 1 } });
    await launch({ platform: 'android' });
    vexpect(android.calls).toEqual([{ headless: true, viewport: { width: 1, height: 1 } }]);
  });

  it('finds the secrets in launch options: baseUrl credentials and secret-named app.env values', () => {
    vexpect(
      launchSecrets({
        baseUrl: 'https://ada%40shop:s3cret%21pw@shop.test/',
        app: {
          id: 'com.example.shop',
          env: {
            API_TOKEN: 'tok-123456',
            DB_PASSWORD: 'hunter22',
            API_URL: 'http://10.0.2.2',
            DEBUG: 'true',
          },
        },
      }),
    ).toEqual(['ada%40shop', 'ada@shop', 's3cret%21pw', 's3cret!pw', 'tok-123456', 'hunter22']);
    vexpect(launchSecrets({ baseUrl: 'http://localhost:3000' })).toEqual([]);
  });

  it('registers launch secrets from the defaults and from launch() options', async () => {
    try {
      registerDriver('fake', fakeDriver());
      setLaunchDefaults({ platform: 'fake', baseUrl: 'https://admin:defaults-pw@shop.test/' });
      await launch({ app: { id: 'x', env: { SESSION_KEY: 'call-session-key' } } });
      vexpect(maskSecrets('defaults-pw call-session-key admin')).toBe('*** *** ***');
    } finally {
      globalSecrets().clear();
    }
  });

  it('setLaunchDefaults checks like the config and returns the previous defaults', () => {
    const previous = setLaunchDefaults({ platform: 'web' });
    vexpect(previous).toEqual({});
    vexpect(getLaunchDefaults()).toEqual({ platform: 'web' });
    vexpect(() => setLaunchDefaults({ headless: 1 } as never)).toThrow(
      'launch defaults.headless must be true or false',
    );
  });
});

describe('launch()', () => {
  it('needs a platform, and says where to set one', async () => {
    const error = await rejection(launch());
    vexpect(error.code).toBe('invalid-request');
    vexpect(error.message).toBe(
      "launch() needs a platform, and none is set. Pass one, for example launch({ platform: 'web' }), or set it in prism.config.ts: use: { platform: 'web' }. Known platforms: android, chromium, firefox, web.",
    );
  });

  it('launches the registered driver with config defaults under call options, without platform, baseUrl and api', async () => {
    const driver = fakeDriver();
    registerDriver('fake', driver);
    setLaunchDefaults({
      platform: 'fake',
      headless: true,
      baseUrl: 'http://shop.test',
      // The api fixture's options (@prismtest/api): never sent to a driver.
      api: { baseUrl: 'http://shop.test/api' },
      viewport: { width: 1, height: 1 },
    });
    const app = await launch({ headless: false, timeoutMs: 2_000 });
    vexpect(driver.calls).toEqual([
      { headless: false, viewport: { width: 1, height: 1 }, timeoutMs: 2_000 },
    ]);
    vexpect(app.platform).toBe('web');
    vexpect(app.session).toBe(driver.fakes[0]?.session);
    vexpect(app.info.id).toBe('abc.sess-1');
  });

  it('types driver-specific options when the caller names them', async () => {
    registerDriver('fake', fakeDriver());
    interface FakeOptions {
      readonly viewport?: { width: number; height: number };
    }
    const app = await launch<FakeOptions>({ platform: 'fake', viewport: { width: 2, height: 2 } });
    vexpect(app.platform).toBe('web');
    // @ts-expect-error headless is a core option and must be a boolean.
    await vexpect(launch({ platform: 'fake', headless: 'no' })).rejects.toThrow(
      'must be true or false',
    );
  });

  it('adds the platform and driver to a driver error, keeping code, details and cause', async () => {
    const cause = new PrismError({
      code: 'app-not-running',
      message: 'Could not start the browser at /x.',
      details: { executablePath: '/x' },
    });
    registerDriver('fake', {
      name: '@acme/fake',
      platforms: ['web'],
      launch: async () => {
        throw cause;
      },
    });
    const error = await rejection(launch({ platform: 'fake' }));
    vexpect(error.message).toBe(
      'Could not launch platform "fake" (@acme/fake): Could not start the browser at /x.',
    );
    vexpect(error.code).toBe('app-not-running');
    vexpect(error.details).toEqual({ executablePath: '/x' });
    vexpect(error.cause).toBe(cause);
  });

  it('keeps the reason of a driver error', async () => {
    registerDriver('fake', {
      name: '@acme/fake',
      platforms: ['web'],
      launch: async () => {
        throw new PrismError({
          code: 'not-interactable',
          reason: 'keyboard-unavailable',
          message: 'No keyboard.',
          retryable: true,
        });
      },
    });
    const error = await rejection(launch({ platform: 'fake' }));
    vexpect(error.reason).toBe('keyboard-unavailable');
    vexpect(error.retryable).toBe(true);
    vexpect(error.details).toEqual({});
  });

  it('passes errors that are not PrismErrors through unchanged', async () => {
    const boom = new TypeError('boom');
    registerDriver('fake', {
      name: '@acme/fake',
      platforms: ['web'],
      launch: async () => {
        throw boom;
      },
    });
    vexpect(await rejection(launch({ platform: 'fake' }))).toBe(boom);
  });
});

/** A fake session with navigate and screenshot, which the auto-wait fake leaves out. */
function webSession(fake: Fake): {
  session: DriverSession;
  navigations: { url: string; options: DriverLaunchOptions | undefined }[];
} {
  const navigations: { url: string; options: DriverLaunchOptions | undefined }[] = [];
  const shot: Screenshot = {
    format: 'png',
    width: 1,
    height: 1,
    scale: 1,
    rotation: 0,
    capturedAt: '2026-12-08T10:00:00.000Z',
    data: new Uint8Array([1]),
  };
  const session = {
    ...fake.session,
    navigate: async (url: string, options?: DriverLaunchOptions) => {
      navigations.push({ url, options });
    },
    screenshot: async () => shot,
  } as DriverSession;
  return { session, navigations };
}

/** A fake driver that declares an options schema, like the Chromium driver. */
function schemaDriver(name = '@acme/web'): ReturnType<typeof fakeDriver> {
  return Object.assign(
    fakeDriver(() => fakeSession({ platform: 'web' }), name),
    {
      options: {
        executablePath: { type: 'string', example: "executablePath: '/usr/bin/chromium'" },
        viewport: {
          type: {
            object: {
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
            },
          },
          nullable: true,
        },
      },
    } satisfies Pick<Driver, 'options'>,
  );
}

describe('driver option schemas (launch.md §9)', () => {
  it('rejects a near miss of a key of app in launch() and in the defaults, for every driver', async () => {
    // A driver with a schema, and one without: core's app keys are checked either way.
    for (const driver of [schemaDriver(), fakeDriver()]) {
      registerDriver('web', driver);
      await vexpect(
        launch({ platform: 'web', app: { id: 'x', actvity: '.Main' } as never }),
      ).rejects.toThrow(
        'launch() options.app.actvity is not a key of app. Did you mean "activity"?',
      );
      vexpect(() =>
        setLaunchDefaults({ platform: 'web', app: { id: 'x', argz: [] } as never }),
      ).toThrow('launch defaults.app.argz is not a key of app. Did you mean "args"?');
      // undefined is not a key, as elsewhere in the options.
      await launch({ platform: 'web', app: { id: 'x', activity: undefined } as never });
      vexpect(driver.calls).toHaveLength(1);
    }
  });

  it('passes other app keys to a driver without a schema, as before P0-28 (launch.md §9.1)', async () => {
    const driver = fakeDriver();
    registerDriver('web', driver);
    setLaunchDefaults({ app: { id: 'x', bundle: 'y' } as never });
    await launch({ platform: 'web', app: { id: 'x', path: './App.app' } as never });
    await launch({ platform: 'web' });
    vexpect(driver.calls).toEqual([
      { app: { id: 'x', path: './App.app' } },
      { app: { id: 'x', bundle: 'y' } },
    ]);
  });

  it("checks app keys strictly against core's and the ones a driver schema adds", async () => {
    const plain = schemaDriver();
    const ios = Object.assign(
      fakeDriver(() => fakeSession({ platform: 'web' }), '@acme/ios'),
      {
        options: {
          app: {
            type: { object: { path: { type: 'string' }, launchArgs: 'string[]' } },
            example: "app: { id: 'com.example.shop', path: './Shop.app' }",
          },
        },
      } satisfies Pick<Driver, 'options'>,
    );
    registerDriver('web', plain);
    registerDriver('ios-sim', ios);
    // A schema without an app entry adds no keys: launch() rejects others.
    vexpect(
      (await rejection(launch({ platform: 'web', app: { id: 'x', path: './App.app' } as never })))
        .message,
    ).toBe(
      'launch() options.app.path is not a key of app for platform "web" (@acme/web). Keys of app: id, activity, args, env; @acme/web adds none.',
    );
    await launch({
      platform: 'ios-sim',
      app: { id: 'x', path: './Shop.app', launchArgs: ['-a'] } as never,
    });
    vexpect(ios.calls).toEqual([{ app: { id: 'x', path: './Shop.app', launchArgs: ['-a'] } }]);
    const typo = await rejection(
      launch({ platform: 'ios-sim', app: { id: 'x', pth: './Shop.app' } as never }),
    );
    vexpect(typo.message).toBe(
      'launch() options.app.pth is not a key of app for platform "ios-sim" (@acme/ios). Did you mean "path"? Keys of app: id, activity, args, env; @acme/ios adds path, launchArgs.',
    );
    vexpect(typo.details).toMatchObject({ param: 'launch() options.app.pth', option: 'app.pth' });
    vexpect(
      (await rejection(launch({ platform: 'ios-sim', app: { id: 'x', path: 1 } as never })))
        .message,
    ).toBe(
      "launch() options.app.path must be a string, but got a whole number. For example: app: { id: 'com.example.shop', path: './Shop.app' }.",
    );
    // Defaults without a platform: another driver's app key is left out, a near miss is not.
    setLaunchDefaults({ app: { id: 'x', path: './Shop.app' } as never });
    await launch({ platform: 'web' });
    vexpect(plain.calls).toEqual([{ app: { id: 'x' } }]);
    setLaunchDefaults({ app: { id: 'x', pth: './Shop.app' } as never });
    await launch({ platform: 'web' });
    vexpect((await rejection(launch({ platform: 'ios-sim' }))).message).toContain(
      'use.app.pth is not a key of app for platform "ios-sim" (@acme/ios). Did you mean "path"?',
    );
  });

  it('rejects a typo in launch() options with a "did you mean", before the driver starts', async () => {
    const web = schemaDriver();
    registerDriver('web', web);
    const error = await rejection(launch({ platform: 'web', headles: true }));
    vexpect(error.code).toBe('invalid-request');
    vexpect(error.message).toBe(
      'launch() options.headles is not an option of platform "web" (@acme/web). Did you mean "headless"? ' +
        'Options of @acme/web: executablePath, viewport; options of every platform: app, baseUrl, device, headless, platform, signal, timeoutMs.',
    );
    vexpect(error.details).toMatchObject({ option: 'headles', platform: 'web' });
    await vexpect(
      launch({ platform: 'web', viewport: { width: '390px', height: 844 } }),
    ).rejects.toThrow('launch() options.viewport.width must be a whole number, but got a string.');
    vexpect(web.calls).toEqual([]);
    // Valid options reach the driver unchanged.
    await launch({ platform: 'web', executablePath: '/usr/bin/chromium', viewport: null });
    vexpect(web.calls).toEqual([{ executablePath: '/usr/bin/chromium', viewport: null }]);
  });

  it('rejects a typo in defaults that name the platform, saying where it comes from', async () => {
    const web = schemaDriver();
    registerDriver('web', web);
    setLaunchDefaults({ platform: 'web', executablepath: '/usr/bin/chromium' });
    const error = await rejection(launch());
    vexpect(error.message).toMatch(
      /^use\.executablepath is not an option of platform "web" \(@acme\/web\)\. Did you mean "executablePath"\? Options of @acme\/web: .*timeoutMs\. It comes from the launch defaults: use in prism\.config\.ts, or setLaunchDefaults\(\)\.$/,
    );
    // The same with a call that overrides other keys, and through another name of the same driver.
    registerDriver('chromium', web);
    await vexpect(launch({ platform: 'chromium', headless: false })).rejects.toThrow(
      /^use\.executablepath is not an option of platform "chromium"/,
    );
    setLaunchDefaults({ platform: 'web', viewport: { width: 1 } });
    await vexpect(launch()).rejects.toThrow(
      'use.viewport.height is required. It comes from the launch defaults',
    );
    vexpect(web.calls).toEqual([]);
  });

  it('does not check defaults it drops: a call on another driver ignores the defaults of web', async () => {
    registerDriver('web', schemaDriver());
    const android = schemaDriver('@acme/android');
    registerDriver('android', android);
    setLaunchDefaults({ platform: 'web', headles: true });
    await launch({ platform: 'android', device: 'emulator-5554' });
    vexpect(android.calls).toEqual([{ device: 'emulator-5554' }]);
  });

  it('defaults without a platform: leaves out keys this driver does not declare, rejects typos and wrong types', async () => {
    const web = schemaDriver();
    registerDriver('web', web);
    // `orientation` belongs to another driver; `viewport` is checked because this driver declares it.
    setLaunchDefaults({
      headless: true,
      orientation: 'portrait',
      viewport: { width: 1, height: 1 },
    });
    await launch({ platform: 'web' });
    vexpect(web.calls).toEqual([{ headless: true, viewport: { width: 1, height: 1 } }]);

    setLaunchDefaults({ headles: true });
    await vexpect(launch({ platform: 'web' })).rejects.toThrow(
      /^use\.headles is not an option of platform "web" \(@acme\/web\)\. Did you mean "headless"\? Options of @acme\/web: .*\. Launch defaults without a platform may hold options of other drivers, .* It comes from the launch defaults/,
    );
    setLaunchDefaults({ viewport: { width: 'wide', height: 1 } });
    await vexpect(launch({ platform: 'web' })).rejects.toThrow(
      'use.viewport.width must be a whole number, but got a string.',
    );
    // The call's own keys are always checked strictly.
    setLaunchDefaults({});
    await vexpect(launch({ platform: 'web', orientation: 'portrait' })).rejects.toThrow(
      'launch() options.orientation is not an option of platform "web"',
    );
    vexpect(web.calls).toHaveLength(1);
  });

  it('defaults without a platform: options of other drivers do not break a web launch (§9.3)', async () => {
    const web = schemaDriver();
    registerDriver('web', web);
    // Android-style keys, none declared by any registered driver: short ones are not taken for typos.
    setLaunchDefaults({
      headless: true,
      avd: 'Pixel_7',
      apk: 'app.apk',
      deviceId: 'emulator-5554',
    });
    await launch({ platform: 'web' });
    vexpect(web.calls).toEqual([{ headless: true }]);

    // A key a registered driver declares is that driver's, even one edit from web's `viewport`.
    const android = Object.assign(schemaDriver('@acme/android'), {
      options: { viewPort: 'string', avd: 'string' },
    } satisfies Pick<Driver, 'options'>);
    registerDriver('android', android);
    setLaunchDefaults({ headless: true, viewPort: 'portrait' });
    await launch({ platform: 'web' });
    vexpect(web.calls[1]).toEqual({ headless: true });
    await launch({ platform: 'android' });
    vexpect(android.calls[0]).toEqual({ headless: true, viewPort: 'portrait' });
  });

  it('defaults without a platform: a lazily loaded driver’s options count once it is loaded', async () => {
    const web = schemaDriver();
    registerDriver('web', web);
    const tablet = { ...schemaDriver('@acme/tablet'), options: { viewPort: 'string' } } as const;
    registerDriver('tablet', {
      packageName: '@acme/tablet',
      exportName: 'tablet',
      importModule: () => Promise.resolve({ tablet }),
    });
    setLaunchDefaults({ viewPort: 'portrait' });
    // Not loaded yet: viewPort looks like a typo of viewport.
    await vexpect(launch({ platform: 'web' })).rejects.toThrow('Did you mean "viewport"?');
    await resolveDriver('tablet');
    await launch({ platform: 'web' });
    vexpect(web.calls).toEqual([{}]);
  });

  it('registerDriver rejects a driver with an invalid schema; a package driver fails on load', async () => {
    const bad = Object.assign(fakeDriver(), { options: { headless: 'boolean' } });
    vexpect(() => registerDriver('bad', bad)).toThrow(
      'The driver @acme/fake declares invalid launch options: "headless" is a shared option',
    );
    registerDriver('lazy', {
      packageName: '@acme/lazy',
      exportName: 'lazy',
      importModule: async () => ({ lazy: { ...fakeDriver(), options: { size: 'float' } } }),
    });
    await vexpect(resolveDriver('lazy')).rejects.toThrow(
      'The driver @acme/fake declares invalid launch options: "size" has an unknown type "float"',
    );
  });
});

describe('App', () => {
  it('find() binds a locator to the session for the retrying expect()', async () => {
    const fake = fakeSession();
    const app = createApp(fake.session);
    const bound = app.find(pay);
    vexpect(bound).toEqual({ session: fake.session, locator: pay });
    await expect(bound).toBeVisible();
    await expect(app.find(by.text('Nope'))).toBeHidden();
  });

  it('wraps act() for each action, with the action data a report would record', async () => {
    const field = n('email', { role: 'textbox', name: 'Email' });
    const slider = n('vol', { role: 'slider', name: 'Volume' });
    const fake = fakeSession({ roots: [screen(payButton(), field, slider)] });
    const app = createApp(fake.session);
    const email = by.role('textbox', { name: 'Email' });
    await app.tap(pay);
    await app.doubleTap(pay);
    await app.hover(pay);
    await app.longPress(pay, { durationMs: 1_000 });
    await app.type(email, 'ada');
    await app.fill(email, 'ada@example.com', { secret: true });
    await app.clear(email);
    await app.setValue(by.role('slider', { name: 'Volume' }), 0.5);
    vexpect(fake.actions.map((a) => a.verb)).toEqual([
      'tap',
      'doubleTap',
      'hover',
      'longPress',
      'type',
      'type',
      'clear',
      'setValue',
    ]);
    vexpect(fake.actions[3]?.options).toMatchObject({ durationMs: 1_000 });
    vexpect(fake.actions[4]).toMatchObject({ text: 'ada' });
    vexpect(fake.actions[4]?.options).not.toHaveProperty('mode', 'replace');
    vexpect(fake.actions[5]).toMatchObject({ text: 'ada@example.com' });
    vexpect(fake.actions[5]?.options).toMatchObject({ mode: 'replace', secret: true });
    vexpect(
      fake.actions.map((a) => (a.target as { node: { nodeId: string } }).node.nodeId),
    ).toEqual(['pay', 'pay', 'pay', 'pay', 'email', 'email', 'email', 'vol']);
  });

  it('types into the focused element when only text is given', async () => {
    const fake = fakeSession();
    const app = createApp(fake.session);
    await app.type('1234', { secret: true });
    vexpect(fake.actions[0]).toMatchObject({ verb: 'type', target: undefined, text: '1234' });
    vexpect(fake.actions[0]?.options).toMatchObject({ secret: true });
  });

  it('auto-waits: tap() waits for the element to appear, polling with the auto-wait back-off', async () => {
    vi.useFakeTimers();
    const fake = fakeSession({ roots: [screen(), screen(), screen(payButton())] });
    const app = createApp(fake.session);
    const run = track(app.tap(pay));
    await vi.advanceTimersByTimeAsync(49);
    vexpect(run.done()).toBe(false);
    vexpect(fake.actions).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    vexpect(run.done()).toBe(true);
    vexpect(fake.actions).toHaveLength(1);
  });

  it('auto-waits up to the action timeout, then fails with element-not-found naming the wait', async () => {
    vi.useFakeTimers();
    const fake = fakeSession({ roots: [screen()] });
    const app = createApp(fake.session);
    const run = track(app.tap(pay, { timeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(999);
    vexpect(run.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    vexpect(run.done()).toBe(true);
    vexpect(run.error().code).toBe('element-not-found');
    vexpect(run.error().message).toContain('1.0s');
  });

  it('uses the launch signal for every action: aborting stops a waiting action with cancelled', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    registerDriver(
      'fake',
      fakeDriver(() => fakeSession({ platform: 'web', roots: [screen()] })),
    );
    const app = await launch({ platform: 'fake', signal: controller.signal });
    const run = track(app.tap(pay));
    await vi.advanceTimersByTimeAsync(100);
    vexpect(run.done()).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    vexpect(run.done()).toBe(true);
    vexpect(run.error().code).toBe('cancelled');
  });

  it('a signal passed to the action wins over the launch signal', async () => {
    const launchSignal = new AbortController();
    const own = new AbortController();
    const fake = fakeSession();
    const app = createApp(fake.session, { signal: launchSignal.signal });
    own.abort();
    vexpect((await rejection(app.tap(pay, { signal: own.signal }))).code).toBe('cancelled');
    launchSignal.abort();
    vexpect((await rejection(app.tap(pay))).code).toBe('cancelled');
  });

  it('navigate() resolves relative URLs against baseUrl and passes call options', async () => {
    const { session, navigations } = webSession(fakeSession({ platform: 'web' }));
    const app = createApp(session, { baseUrl: 'http://shop.test/app/' });
    await app.navigate('cart?x=1', { timeoutMs: 5_000 });
    await app.navigate('/login');
    await app.navigate('https://other.test/');
    vexpect(navigations).toEqual([
      { url: 'http://shop.test/app/cart?x=1', options: { timeoutMs: 5_000 } },
      { url: 'http://shop.test/login', options: {} },
      { url: 'https://other.test/', options: {} },
    ]);
  });

  it('navigate() explains a relative URL without baseUrl, and a session without navigation', async () => {
    const { session } = webSession(fakeSession({ platform: 'web' }));
    const relative = await rejection(createApp(session).navigate('/login?token=abcdefgh'));
    vexpect(relative.code).toBe('invalid-request');
    vexpect(relative.message).toMatch(
      /^navigate\("\/login\?token=\*\*\*"\) got a relative URL, but no baseUrl is set\./,
    );
    // createApp() takes any string; a base that cannot resolve a relative URL is explained, masked.
    for (const [baseUrl, shown] of [
      ['localhost:3000', 'localhost:3000'],
      ['ada:s3cret-pw@shop.test', '***@shop.test'],
    ]) {
      const bad = await rejection(createApp(session, { baseUrl }).navigate('/cart?token=abcdefgh'));
      vexpect(bad.code).toBe('invalid-request');
      vexpect(bad.message).toBe(
        `navigate("/cart?token=***") could not resolve the URL against baseUrl "${shown}", which is not an absolute URL. Set baseUrl to an absolute http:, https: or file: URL, for example baseUrl: 'http://localhost:3000', or pass an absolute URL to navigate().`,
      );
      vexpect(bad.details).toEqual({ param: 'baseUrl' });
    }
    // launch() rejects such a baseUrl before starting anything.
    registerDriver('fake', fakeDriver());
    vexpect(
      (await rejection(launch({ platform: 'fake', baseUrl: 'localhost:3000' }))).message,
    ).toMatch(
      /^launch\(\) options\.baseUrl must be an absolute http:, https: or file: URL, but got "localhost:3000"/,
    );
    const native = await rejection(createApp(fakeSession().session).navigate('https://x.test'));
    vexpect(native.code).toBe('unsupported');
    vexpect(native.message).toBe(
      "navigate() opens web pages, but this session runs on android, whose driver cannot navigate. Use it with platform: 'web', or open a screen of the app with taps.",
    );
  });

  it('signInWith() sets the cookies, then opens baseUrl or the given page', async () => {
    const { session, navigations } = webSession(fakeSession({ platform: 'web' }));
    const set: { cookies: readonly SessionCookie[]; options: CallOptions | undefined }[] = [];
    const withCookies: DriverSession = {
      ...session,
      setCookies: async (cookies, options) => {
        set.push({ cookies, options });
      },
    };
    const launchSignal = new AbortController();
    const cookies: SessionCookie[] = [{ name: 'sid', value: 'abc', domain: 'shop.test' }];
    const app = createApp(withCookies, {
      baseUrl: 'http://shop.test/app/',
      signal: launchSignal.signal,
    });
    await app.signInWith({ cookies });
    await app.signInWith(cookies, { navigate: 'orders', timeoutMs: 2_000 });
    await app.signInWith({ cookies }, { navigate: false });
    vexpect(set.map((s) => s.cookies)).toEqual([cookies, cookies, cookies]);
    vexpect(set[1]?.options).toEqual({ timeoutMs: 2_000, signal: launchSignal.signal });
    vexpect(navigations).toEqual([
      { url: 'http://shop.test/app/', options: { signal: launchSignal.signal } },
      {
        url: 'http://shop.test/app/orders',
        options: { timeoutMs: 2_000, signal: launchSignal.signal },
      },
    ]);
    // Without baseUrl nothing is opened unless asked.
    navigations.length = 0;
    await createApp(withCookies).signInWith({ cookies });
    vexpect(navigations).toEqual([]);
  });

  it('signInWith() explains an empty or missing session and a driver without cookies', async () => {
    const { session } = webSession(fakeSession({ platform: 'web' }));
    const setCookies = vi.fn(async () => undefined);
    const app = createApp({ ...session, setCookies } as DriverSession);
    const empty = await rejection(app.signInWith({ cookies: [] }));
    vexpect(empty.code).toBe('invalid-request');
    vexpect(empty.message).toMatch(/^signInWith\(\) got a session with no cookies/);
    const missing = await rejection(app.signInWith(undefined as unknown as SessionCookie[]));
    vexpect(missing.message).toBe(
      'signInWith() needs an API session, for example app.signInWith(api.session), or an array of cookies.',
    );
    vexpect(setCookies).not.toHaveBeenCalled();
    const native = await rejection(
      createApp(fakeSession().session).signInWith({
        cookies: [{ name: 'sid', value: 'abc', domain: 'shop.test' }],
      }),
    );
    vexpect(native.code).toBe('unsupported');
    vexpect(native.message).toBe(
      "signInWith() sets cookies in the browser, but this session runs on android, whose driver cannot set cookies. Use it with platform: 'web', or sign in through the app's UI.",
    );
  });

  it('signInWith() checks every cookie first, naming itself, and never shows a value', async () => {
    const { session } = webSession(fakeSession({ platform: 'web' }));
    const setCookies = vi.fn(async () => undefined);
    const app = createApp({ ...session, setCookies } as DriverSession);
    const bad = await rejection(
      app.signInWith([
        { name: 'sid', value: 'abcd-secret', domain: 'shop.test' },
        { name: 'csrf', value: 'abcd-secret', domain: 'localhost:3000' },
      ]),
    );
    vexpect(bad.code).toBe('invalid-request');
    vexpect(bad.message).toMatch(
      /^signInWith\(\) got an invalid cookie: cookies\[1\] \("csrf"\)\.domain must be a host name without a port/,
    );
    vexpect(bad.message).not.toContain('abcd-secret');
    // A session holds every cookie the client got, so the message says this one may be unrelated.
    vexpect(bad.message).toContain('This cookie may be unrelated to signing in');
    vexpect(bad.message).toContain('api.session.cookies.filter(');
    vexpect(setCookies).not.toHaveBeenCalled();
  });

  it('signInWith() refuses a navigate that is neither a string nor false, before any cookie', async () => {
    const { session } = webSession(fakeSession({ platform: 'web' }));
    const setCookies = vi.fn(async () => undefined);
    const app = createApp({ ...session, setCookies } as DriverSession);
    const cookies: SessionCookie[] = [{ name: 'sid', value: 'abc', domain: 'shop.test' }];
    for (const [navigate, shown] of [
      [true, 'got true'],
      [0, 'got 0'],
      [null, 'got null'],
      [new URL('http://shop.test/'), 'got a value of type object'],
    ] as const) {
      const err = await rejection(
        app.signInWith({ cookies }, { navigate: navigate as unknown as string }),
      );
      vexpect(err.code).toBe('invalid-request');
      vexpect(err.details).toEqual({ param: 'navigate' });
      vexpect(err.message).toContain(
        `signInWith() navigate must be a URL or path to open, or false to open nothing, but ${shown}.`,
      );
    }
    vexpect(setCookies).not.toHaveBeenCalled();
  });

  it('signInWith() registers auth cookie values, so a failing test report masks them', async () => {
    try {
      const { session } = webSession(fakeSession({ platform: 'web' }));
      const app = createApp({ ...session, setCookies: async () => undefined } as DriverSession);
      await app.signInWith(
        [
          { name: 'sid', value: 'sid-1234', domain: 'shop.test', httpOnly: true },
          { name: 'jwt', value: 'eyJhbGciOiJIUzI1NiJ9.e30.sig', domain: 'shop.test' },
          { name: 'theme', value: 'dark', domain: 'shop.test' },
        ],
        { navigate: false },
      );
      // What the runner reports for a test that failed with the values in its message.
      const report = formatTestError(
        serializeError(new Error('sid-1234 / eyJhbGciOiJIUzI1NiJ9.e30.sig / dark')),
      );
      vexpect(report).toContain('*** / *** / dark');
      vexpect(report).not.toContain('sid-1234');
      vexpect(report).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    } finally {
      clearSecretsForTest();
    }
  });

  it('signInWith() fails before setting cookies when it cannot open the page', async () => {
    const setCookies = vi.fn(async () => undefined);
    const cookies: SessionCookie[] = [{ name: 'sid', value: 'abc', domain: 'shop.test' }];
    // A driver with cookies but no navigation (a future WebView driver).
    const { session: native } = fakeSession();
    const noNav = createApp({ ...native, setCookies } as DriverSession, {
      baseUrl: 'http://shop.test/',
    });
    const asked = await rejection(
      noNav.signInWith({ cookies }, { navigate: '/orders?token=secret-token' }),
    );
    vexpect(asked.code).toBe('unsupported');
    vexpect(asked.message).toMatch(/^signInWith\(\) was asked to open "\/orders\?token=\*\*\*"/);
    vexpect(asked.message).not.toContain('secret-token');
    vexpect(setCookies).not.toHaveBeenCalled();
    // The default (baseUrl) is skipped on such a driver, and navigate: false is fine.
    await noNav.signInWith({ cookies });
    await noNav.signInWith({ cookies }, { navigate: false });
    vexpect(setCookies).toHaveBeenCalledTimes(2);
    // A relative page without baseUrl fails before the cookies too.
    setCookies.mockClear();
    const { session } = webSession(fakeSession({ platform: 'web' }));
    const relative = await rejection(
      createApp({ ...session, setCookies } as DriverSession).signInWith(
        { cookies },
        { navigate: '/orders' },
      ),
    );
    vexpect(relative.code).toBe('invalid-request');
    vexpect(setCookies).not.toHaveBeenCalled();
  });

  it('screenshot() and close() go to the session', async () => {
    const { session } = webSession(fakeSession({ platform: 'web' }));
    const close = vi.fn(async () => undefined);
    const app = createApp({ ...session, close } as DriverSession);
    vexpect((await app.screenshot()).format).toBe('png');
    await app.close();
    vexpect(close).toHaveBeenCalledTimes(1);
  });
});
