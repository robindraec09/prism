import { afterEach, beforeEach, describe, expect as vexpect, it, vi } from 'vitest';

import {
  PrismError,
  by,
  checkLaunchOptions,
  createApp,
  expect,
  getLaunchDefaults,
  launch,
  registerDriver,
  registeredDrivers,
  resolveDriver,
  setLaunchDefaults,
  type Driver,
  type DriverLaunchOptions,
  type DriverSession,
  type Screenshot,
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
import { mergeLaunchOptions } from './options.js';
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
  it('knows web, chromium and android out of the box, without importing their packages', () => {
    vexpect(registeredDrivers()).toEqual(['android', 'chromium', 'web']);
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
      'No driver is registered for platform "chrome". Did you mean "chromium"? Known platforms: android, chromium, web. A plugin adds one with registerDriver("chrome", driver).',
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
        `use.baseUrl must be an absolute URL, but got "/x". For example: baseUrl: 'http://localhost:3000'.`,
      ],
      [
        { app: { id: 1 } },
        `use.app.id must be a non-empty string, but got 1. For example: use.app: { id: 'com.example.shop' }.`,
      ],
      [
        { app: { id: 'a', args: [1] } },
        "use.app.args must be an array of strings, but got an array. For example: args: ['--demo'].",
      ],
      [
        { timeoutMs: -1 },
        'use.timeoutMs must be a finite number of milliseconds >= 0, but got -1. Pass for example 5000 for 5 s.',
      ],
      [
        [],
        `use must be an object, but got an array. For example: { platform: 'web', headless: true }.`,
      ],
    ];
    for (const [value, message] of bad) {
      vexpect(() => checkLaunchOptions(value, 'use', true)).toThrow(message);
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
  });

  it('merges call options over the defaults, key by key, ignoring undefined', () => {
    vexpect(
      mergeLaunchOptions(
        { platform: 'web', headless: true, viewport: { width: 1, height: 1 } },
        { headless: false, viewport: undefined },
      ),
    ).toEqual({ platform: 'web', headless: false, viewport: { width: 1, height: 1 } });
    // `web` and `chromium` are the same driver: the defaults still apply.
    vexpect(
      mergeLaunchOptions({ platform: 'web', headless: true }, { platform: 'chromium' }),
    ).toEqual({
      platform: 'chromium',
      headless: true,
    });
  });

  it('drops the defaults when the call names a platform with another driver', () => {
    vexpect(
      mergeLaunchOptions(
        { platform: 'web', executablePath: '/usr/bin/chrome' },
        { platform: 'android', device: 'emulator-5554' },
      ),
    ).toEqual({ platform: 'android', device: 'emulator-5554' });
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
      "launch() needs a platform, and none is set. Pass one, for example launch({ platform: 'web' }), or set it in prism.config.ts: use: { platform: 'web' }. Known platforms: android, chromium, web.",
    );
  });

  it('launches the registered driver with config defaults under call options, without platform and baseUrl', async () => {
    const driver = fakeDriver();
    registerDriver('fake', driver);
    setLaunchDefaults({
      platform: 'fake',
      headless: true,
      baseUrl: 'http://shop.test',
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
    const native = await rejection(createApp(fakeSession().session).navigate('https://x.test'));
    vexpect(native.code).toBe('unsupported');
    vexpect(native.message).toBe(
      "navigate() opens web pages, but this session runs on android, whose driver cannot navigate. Use it with platform: 'web', or open a screen of the app with taps.",
    );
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
