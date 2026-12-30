import { readFileSync } from 'node:fs';

import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  KNOWN_APP_STATES,
  KNOWN_CRASH_KINDS,
  KNOWN_DRIVER_EVENTS,
  KNOWN_VIDEO_FORMATS,
  OPTIONAL_SESSION_MEMBERS,
  PrismError,
  isPrismError,
  requireSessionMember,
  unsupportedMember,
  type ActionOptions,
  type ActionResult,
  type AppLaunch,
  type AppState,
  type CallOptions,
  type ContextId,
  type ContextList,
  type DriverEvent,
  type DriverEventListener,
  type DriverEventName,
  type DriverSession,
  type ElementActionOptions,
  type FindOptions,
  type FindResult,
  type HideKeyboardResult,
  type InstalledApp,
  type KeyboardState,
  type LaunchAppResult,
  type NodeTarget,
  type OptionalSessionMember,
  type Recording,
  type RecordingOptions,
  type ResetAppOptions,
  type ResolvedLocator,
  type Screenshot,
  type ScreenshotOptions,
  type SelectOption,
  type SelectResult,
  type Target,
  type TreeOptions,
  type UiSnapshot,
} from '../index.js';

/** The members P1-01 adds, in declaration order. */
const PHASE_1_MEMBERS = [
  'installApp',
  'uninstallApp',
  'clearAppData',
  'resetApp',
  'launchApp',
  'terminateApp',
  'appState',
  'startRecording',
  'stopRecording',
  'abortRecording',
  'keyboardState',
  'hideKeyboard',
  'select',
  'listContexts',
  'attachContext',
  'onEvent',
] as const satisfies readonly OptionalSessionMember[];

type Phase1Member = (typeof PHASE_1_MEMBERS)[number];

/** The members phase 0 shipped (driver-interface.md §4); P1-01 must not change them. */
const PHASE_0_OPTIONAL = [
  'find',
  'type',
  'navigate',
  'doubleTap',
  'hover',
  'longPress',
  'clear',
  'setValue',
  'swipe',
  'scroll',
  'scrollIntoView',
  'drag',
  'pinch',
  'pressKey',
  'back',
  'home',
  'hitTest',
  'waitForIdle',
  'getCookies',
  'setCookies',
  'clearCookies',
] as const satisfies readonly OptionalSessionMember[];

const screen = { width: 360, height: 800, scale: 3, rotation: 0, orientation: 'portrait' } as const;

const snapshot: UiSnapshot = {
  snapshotId: 'k7q2xm4p.s-1',
  capturedAt: '2026-12-30T10:00:00.000Z',
  platform: 'android',
  screen,
  nodeCount: 1,
  truncated: false,
  root: {
    id: 'n0',
    role: 'application',
    name: 'Shop',
    text: null,
    value: null,
    testId: null,
    nativeType: 'android.widget.FrameLayout',
    bounds: { x: 0, y: 0, width: 360, height: 800 },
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
    children: [],
  },
};

const shot: Screenshot = {
  format: 'png',
  width: 1080,
  height: 2400,
  scale: 3,
  rotation: 0,
  capturedAt: '2026-12-30T10:00:01.000Z',
  data: new Uint8Array([0x89]),
};

/** A session with only the required (phase 0) members: it must still compile. */
function minimalSession(platform: 'android' | 'web' = 'android'): DriverSession {
  return {
    info: {
      id: 'k7q2xm4p.sess-1',
      platform,
      device: { platform, osVersion: '14', model: 'fake', emulator: true, screen },
    },
    capabilities: new Set(),
    tree: async (_options?: TreeOptions) => snapshot,
    tap: async (target: Target, _options?: ActionOptions): Promise<ActionResult> => ({
      at: target.point ?? { x: 1, y: 1 },
      durationMs: 1,
    }),
    screenshot: async (_options?: ScreenshotOptions) => shot,
    close: async (_options?: CallOptions) => undefined,
  };
}

describe('phase 1 driver interface members (P1-01)', () => {
  it('keeps the required members of phase 0 and makes every new member optional', () => {
    expectTypeOf<Exclude<keyof DriverSession, OptionalSessionMember>>().toEqualTypeOf<
      'info' | 'capabilities' | 'tree' | 'tap' | 'screenshot' | 'close'
    >();
    expectTypeOf<OptionalSessionMember>().toEqualTypeOf<
      (typeof PHASE_0_OPTIONAL)[number] | Phase1Member
    >();
    expect([...OPTIONAL_SESSION_MEMBERS]).toEqual([...PHASE_0_OPTIONAL, ...PHASE_1_MEMBERS]);
    expect(Object.isFrozen(OPTIONAL_SESSION_MEMBERS)).toBe(true);
  });

  it('leaves the signatures of existing members unchanged', () => {
    expectTypeOf<DriverSession['tap']>().toEqualTypeOf<
      (target: Target, options?: ActionOptions) => Promise<ActionResult>
    >();
    expectTypeOf<DriverSession['find']>().toEqualTypeOf<
      ((locator: ResolvedLocator, options?: FindOptions) => Promise<FindResult>) | undefined
    >();
    expectTypeOf<DriverSession['close']>().toEqualTypeOf<
      (options?: CallOptions) => Promise<void>
    >();
    expectTypeOf<DriverSession['clear']>().toEqualTypeOf<
      ((target: Target, options?: ElementActionOptions) => Promise<ActionResult>) | undefined
    >();
  });

  it('types each new member', () => {
    type M<K extends Phase1Member> = NonNullable<DriverSession[K]>;
    expectTypeOf<M<'installApp'>>().toEqualTypeOf<
      (path: string, options?: CallOptions) => Promise<InstalledApp>
    >();
    expectTypeOf<M<'uninstallApp'>>().toEqualTypeOf<
      (id: string, options?: CallOptions) => Promise<void>
    >();
    expectTypeOf<M<'clearAppData'>>().toEqualTypeOf<
      (id: string, options?: CallOptions) => Promise<void>
    >();
    expectTypeOf<M<'resetApp'>>().toEqualTypeOf<
      (id: string, options?: ResetAppOptions) => Promise<void>
    >();
    expectTypeOf<M<'launchApp'>>().toEqualTypeOf<
      (app: AppLaunch, options?: CallOptions) => Promise<LaunchAppResult>
    >();
    expectTypeOf<M<'terminateApp'>>().toEqualTypeOf<
      (id: string, options?: CallOptions) => Promise<void>
    >();
    expectTypeOf<M<'appState'>>().toEqualTypeOf<
      (id: string, options?: CallOptions) => Promise<AppState>
    >();
    expectTypeOf<M<'startRecording'>>().toEqualTypeOf<
      (options?: RecordingOptions) => Promise<void>
    >();
    expectTypeOf<M<'stopRecording'>>().toEqualTypeOf<
      (options?: CallOptions) => Promise<Recording>
    >();
    expectTypeOf<M<'abortRecording'>>().toEqualTypeOf<(options?: CallOptions) => Promise<void>>();
    expectTypeOf<M<'keyboardState'>>().toEqualTypeOf<
      (options?: CallOptions) => Promise<KeyboardState>
    >();
    expectTypeOf<M<'hideKeyboard'>>().toEqualTypeOf<
      (options?: CallOptions) => Promise<HideKeyboardResult>
    >();
    expectTypeOf<M<'select'>>().toEqualTypeOf<
      (
        target: Target,
        option: SelectOption | readonly SelectOption[],
        options?: ElementActionOptions,
      ) => Promise<SelectResult>
    >();
    expectTypeOf<M<'listContexts'>>().toEqualTypeOf<
      (options?: CallOptions) => Promise<ContextList>
    >();
    expectTypeOf<M<'attachContext'>>().toEqualTypeOf<
      (id: ContextId, options?: CallOptions) => Promise<DriverSession>
    >();
    expectTypeOf<M<'onEvent'>>().toEqualTypeOf<(listener: DriverEventListener) => () => void>();
    // AppLaunch is the session.start app plus the app.launch extras.
    expectTypeOf<AppLaunch>().toHaveProperty('deepLink').toEqualTypeOf<string | undefined>();
    expectTypeOf<AppLaunch>().toHaveProperty('coldStart').toEqualTypeOf<boolean | undefined>();
  });

  it.each(PHASE_1_MEMBERS)(
    'answers unsupported naming %s when a driver leaves it out',
    (member) => {
      const session = minimalSession();
      expect(session[member]).toBeUndefined();
      let caught: unknown;
      try {
        requireSessionMember(session, member);
      } catch (error) {
        caught = error;
      }
      expect(isPrismError(caught, 'unsupported')).toBe(true);
      const error = caught as PrismError;
      expect(error.retryable).toBe(false);
      expect(error.details).toEqual({ feature: member, member, platform: 'android' });
      expect(error.message).toContain(`DriverSession.${member} needs the driver member ${member}`);
      expect(error.message).toContain('android driver');
      // Says what to do next (PRD principle 4), not just what is missing.
      expect(error.message.split('. ').length).toBeGreaterThan(1);
    },
  );

  it('starts the message with the feature the user called', () => {
    const error = unsupportedMember(minimalSession('web'), 'installApp', 'app.install()');
    expect(error.message).toBe(
      'app.install() needs the driver member installApp, which the web driver of this session does not implement. ' +
        'App lifecycle needs an Android or iOS driver; a browser session has no apps to install or launch.',
    );
    // details keeps what the caller asked for, so reports can show it without parsing the message.
    expect(error.details).toEqual({
      feature: 'app.install()',
      member: 'installApp',
      platform: 'web',
    });
  });

  it('has a next step for every optional member', () => {
    for (const member of OPTIONAL_SESSION_MEMBERS) {
      const message = unsupportedMember(minimalSession(), member).message;
      expect(message).toMatch(/does not implement\. .{10,}/);
    }
  });

  it('returns a present member bound to its session', async () => {
    class FakeAndroidSession {
      readonly info = minimalSession().info;
      readonly capabilities = new Set<string>();
      readonly installed = new Set<string>();
      readonly tree = async () => snapshot;
      readonly tap = async (): Promise<ActionResult> => ({ at: { x: 0, y: 0 }, durationMs: 0 });
      readonly screenshot = async () => shot;
      readonly close = async () => undefined;
      // A method (not an arrow) uses `this`; requireSessionMember must bind it.
      installApp(this: FakeAndroidSession, path: string): Promise<InstalledApp> {
        this.installed.add(path);
        return Promise.resolve({ id: 'com.example.shop' });
      }
    }
    const fake = new FakeAndroidSession();
    const session: DriverSession = fake;
    const installApp = requireSessionMember(session, 'installApp', 'app.install()');
    expect(await installApp('app-debug.apk')).toEqual({ id: 'com.example.shop' });
    expect(fake.installed.has('app-debug.apk')).toBe(true);
  });

  it('can be implemented in full by a driver', async () => {
    const listeners = new Set<DriverEventListener>();
    let recording: RecordingOptions | undefined;
    const base = minimalSession();
    const session: DriverSession = {
      ...base,
      installApp: async () => ({ id: 'com.example.shop', version: '2.4.1' }),
      uninstallApp: async () => undefined,
      clearAppData: async () => undefined,
      resetApp: async () => undefined,
      launchApp: async (app) => ({ pid: app.coldStart === true ? 2 : 1, launchMs: 800 }),
      terminateApp: async () => undefined,
      appState: async (id) => (id === 'com.example.shop' ? 'foreground' : 'notInstalled'),
      startRecording: async (options) => {
        if (recording !== undefined) {
          throw new PrismError({
            code: 'invalid-request',
            message: 'A recording is already running. Stop it before starting another.',
          });
        }
        recording = options ?? {};
      },
      stopRecording: async () => ({
        path: recording?.path ?? '/tmp/prism-rec-1.mp4',
        format: 'mp4',
        durationMs: 1_000,
        bytes: 2_048,
      }),
      abortRecording: async () => {
        recording = undefined;
      },
      keyboardState: async () => ({ shown: false }),
      hideKeyboard: async () => ({ hidden: true }),
      select: async (target, option) => ({
        at: target.point ?? { x: 10, y: 10 },
        durationMs: 5,
        selected: (Array.isArray(option) ? option : [option]).map((o: SelectOption, i) => ({
          label: o.label ?? `option ${i}`,
          value: o.value ?? null,
          index: o.index ?? i,
        })),
      }),
      listContexts: async () => ({
        contexts: [
          { id: 'native', kind: 'native' },
          { id: 'web:9A3F', kind: 'web', title: 'Checkout' },
        ],
        uninspectable: [],
      }),
      attachContext: async (id) => (id === 'native' ? session : base),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    const launch = requireSessionMember(session, 'launchApp');
    expect(
      await launch({ id: 'com.example.shop', deepLink: 'shop://orders/1', coldStart: true }),
    ).toEqual({ pid: 2, launchMs: 800 });
    await requireSessionMember(session, 'startRecording')({ path: '/tmp/a.mp4' });
    await expect(requireSessionMember(session, 'startRecording')()).rejects.toThrow(
      'already running',
    );
    expect((await requireSessionMember(session, 'stopRecording')()).path).toBe('/tmp/a.mp4');
    await requireSessionMember(session, 'abortRecording')();
    // After an abort a new recording can start.
    await requireSessionMember(session, 'startRecording')({ path: '/tmp/b.mp4' });
    await requireSessionMember(session, 'terminateApp')('com.example.shop');
    expect(await requireSessionMember(session, 'appState')('com.example.shop')).toBe('foreground');
    expect(await requireSessionMember(session, 'appState')('com.example.other')).toBe(
      'notInstalled',
    );
    const picked = await requireSessionMember(session, 'select')({ point: { x: 1, y: 2 } }, [
      { label: 'Red' },
      { index: 3 },
    ]);
    expect(picked.selected).toEqual([
      { label: 'Red', value: null, index: 0 },
      { label: 'option 1', value: null, index: 3 },
    ]);
    const { contexts } = await requireSessionMember(session, 'listContexts')();
    expect(contexts.map((c) => (c.kind === 'web' ? c.title : c.id))).toEqual([
      'native',
      'Checkout',
    ]);
    expect(await requireSessionMember(session, 'attachContext')('native')).toBe(session);

    const seen: string[] = [];
    const off = requireSessionMember(
      session,
      'onEvent',
    )((event) => {
      if (event.name === 'app.crashed') seen.push(`${event.data.appId}:${event.data.kind}`);
      else seen.push(event.name);
    });
    const crash: DriverEvent = {
      name: 'app.crashed',
      time: '2026-12-30T10:00:02.000Z',
      source: 'host',
      data: { appId: 'com.example.shop', kind: 'anr', log: 'line 1\nline 2' },
    };
    const created: DriverEvent = {
      name: 'webview.created',
      time: '2026-12-30T10:00:03.000Z',
      source: 'agent',
      data: {
        nodeId: 'n14',
        snapshotId: 'k7q2xm4p.s-2',
        appId: 'com.example.shop',
        bounds: { x: 0, y: 80, width: 360, height: 640 },
      },
    };
    for (const listener of listeners) {
      listener(crash);
      listener(created);
    }
    off();
    expect(listeners.size).toBe(0);
    expect(seen).toEqual(['com.example.shop:anr', 'webview.created']);
  });

  it('rejects implementations that accept fewer inputs than the contract', () => {
    const narrowSelect = async (
      target: NodeTarget,
      option: SelectOption,
    ): Promise<SelectResult> => ({
      at: { x: target.node.nodeId.length, y: 0 },
      durationMs: 0,
      selected: [{ label: option.label ?? '', value: null, index: 0 }],
    });
    const narrowAttach = async (_id: 'native'): Promise<DriverSession> => minimalSession();
    // @ts-expect-error -- select must accept every Target and option arrays
    const selectOnlyNodes: Pick<DriverSession, 'select'> = { select: narrowSelect };
    // @ts-expect-error -- attachContext must accept web contexts too
    const attachOnlyNative: Pick<DriverSession, 'attachContext'> = { attachContext: narrowAttach };
    expect([selectOnlyNodes, attachOnlyNative]).toHaveLength(2);
  });

  it('makes select options exclusive', () => {
    const ok: SelectOption[] = [{ label: 'Red' }, { value: 'r' }, { index: 0 }];
    // @ts-expect-error -- exactly one of label, value, index
    const both: SelectOption = { label: 'Red', value: 'r' };
    // @ts-expect-error -- one field is required
    const none: SelectOption = {};
    expect([ok, both, none]).toHaveLength(3);
  });

  it('keeps known-value lists and their types in step', () => {
    expectTypeOf<(typeof KNOWN_DRIVER_EVENTS)[number]>().toEqualTypeOf<DriverEventName>();
    expectTypeOf<DriverEvent['name']>().toEqualTypeOf<DriverEventName>();
    expect(new Set(KNOWN_DRIVER_EVENTS).size).toBe(KNOWN_DRIVER_EVENTS.length);
    // Values from protocol.md §7.1 (app.state) and §8 (app.crashed kind).
    expect(KNOWN_APP_STATES).toEqual(['notInstalled', 'notRunning', 'background', 'foreground']);
    expect(KNOWN_CRASH_KINDS).toEqual(['crash', 'anr', 'killed']);
    expect(KNOWN_VIDEO_FORMATS).toContain('mp4');
  });

  it('keeps known app states and phase 1 event names in step with protocol.md', () => {
    const md = readFileSync(
      new URL('../../../../docs/design/protocol.md', import.meta.url),
      'utf8',
    );
    // §7.1: | `app.state` | `id` → `notInstalled` \| `notRunning` \| ... | Agent | 1 |
    const appStateRow = md.split('\n').find((line) => line.startsWith('| `app.state` |'));
    expect(appStateRow).toBeDefined();
    const result = (appStateRow?.split(/(?<!\\)\|/)[2] ?? '').split('→')[1] ?? '';
    const states = [...result.matchAll(/`(\w+)`/g)].map((m) => m[1]);
    expect(states).toEqual([...KNOWN_APP_STATES]);

    // §8: every phase 1 event core understands. Alerts (IOS-4) come with the
    // alert members, so they are not in DriverEventMap yet.
    const events = md.slice(md.indexOf('## 8. Events'), md.indexOf('## 9. '));
    const phase1 = events
      .split('\n')
      .filter((line) => /^\| `[\w.]+`.*\| 1 \|$/.test(line))
      .flatMap((line) => [...(line.split('|')[1] ?? '').matchAll(/`([\w.]+)`/g)].map((m) => m[1]))
      .filter((name) => name !== 'alert.appeared' && name !== 'alert.dismissed');
    expect(phase1).toEqual([...KNOWN_DRIVER_EVENTS]);
  });
});
