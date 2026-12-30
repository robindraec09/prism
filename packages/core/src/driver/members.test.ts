import { readFileSync } from 'node:fs';

import { describe, expect, expectTypeOf, it } from 'vitest';

import type { PrismError } from '../index.js';
import {
  DRIVER_EVENT_NAMES,
  KNOWN_APP_STATES,
  PHASE1_SESSION_MEMBERS,
  isPrismError,
  requireSessionMember,
  type AppState,
  type DriverEvent,
  type DriverSession,
  type OptionalSessionMember,
  type SelectOption,
  type UiSnapshot,
} from '../index.js';

const screen = { width: 360, height: 800, scale: 3, rotation: 0, orientation: 'portrait' } as const;

/** A driver session with only the required members, as a phase 0 driver has. */
function minimalSession(): DriverSession {
  const snapshot: UiSnapshot = {
    snapshotId: 'fake0001.s-1',
    capturedAt: '2026-12-30T10:00:00.000Z',
    platform: 'android',
    screen,
    nodeCount: 0,
    truncated: false,
    root: {
      id: 'n0',
      role: 'application',
      name: null,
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
  return {
    info: {
      id: 'fake0001.sess-1',
      platform: 'android',
      device: { platform: 'android', osVersion: '14', model: 'fake', emulator: true, screen },
    },
    capabilities: new Set(),
    tree: () => Promise.resolve(snapshot),
    tap: () => Promise.resolve({ at: { x: 1, y: 1 }, durationMs: 0 }),
    screenshot: () =>
      Promise.resolve({
        format: 'png',
        width: 1,
        height: 1,
        scale: 1,
        rotation: 0,
        capturedAt: '2026-12-30T10:00:00.000Z',
        data: new Uint8Array(),
      }),
    close: () => Promise.resolve(),
  };
}

describe('phase 1 DriverSession members', () => {
  it('lists exactly the optional members that phase 1 adds', () => {
    // Every listed name is an optional member (checked by `satisfies` in members.ts)
    // and none of them is already used by phase 0 code.
    expect(new Set(PHASE1_SESSION_MEMBERS).size).toBe(PHASE1_SESSION_MEMBERS.length);
    expectTypeOf<(typeof PHASE1_SESSION_MEMBERS)[number]>().toMatchTypeOf<OptionalSessionMember>();
    expectTypeOf<'tap'>().not.toMatchTypeOf<OptionalSessionMember>();
    expectTypeOf<'tree'>().not.toMatchTypeOf<OptionalSessionMember>();
    expectTypeOf<'find'>().toMatchTypeOf<OptionalSessionMember>();
  });

  it('keeps a driver with only the required members compiling', () => {
    const session = minimalSession();
    for (const member of PHASE1_SESSION_MEMBERS) expect(session[member]).toBeUndefined();
  });

  it.each(PHASE1_SESSION_MEMBERS)('answers unsupported naming %s when it is missing', (member) => {
    const session = minimalSession();
    let caught: unknown;
    try {
      requireSessionMember(session, member, `the ${member} step`);
    } catch (error) {
      caught = error;
    }
    expect(isPrismError(caught, 'unsupported')).toBe(true);
    const error = caught as PrismError;
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(`DriverSession.${member}`);
    expect(error.message).toContain(`the ${member} step`);
    expect(error.message).toContain('android driver');
    expect(error.details).toEqual({ feature: `the ${member} step`, member, platform: 'android' });
  });

  it('defaults the feature to the member name', () => {
    expect(() => requireSessionMember(minimalSession(), 'hideKeyboard')).toThrow(
      /^hideKeyboard needs DriverSession\.hideKeyboard/,
    );
  });

  it('returns a present member bound to its session', async () => {
    class ClassSession {
      readonly appId = 'com.example.shop';
      launchApp(appId: string): Promise<{ pid: number }> {
        return Promise.resolve({ pid: appId === this.appId ? 42 : 0 });
      }
    }
    const session = Object.assign(minimalSession(), {
      launchApp: ClassSession.prototype.launchApp,
      appId: 'com.example.shop',
    });
    const launchApp = requireSessionMember(session, 'launchApp');
    await expect(launchApp('com.example.shop')).resolves.toEqual({ pid: 42 });
    expectTypeOf(launchApp).toEqualTypeOf<NonNullable<DriverSession['launchApp']>>();
  });

  it('types a full phase 1 driver', async () => {
    const events: DriverEvent[] = [];
    const listeners = new Set<(e: DriverEvent) => void>();
    const session: DriverSession = {
      ...minimalSession(),
      installApp: () => Promise.resolve({ appId: 'com.example.shop', version: '1.0' }),
      uninstallApp: () => Promise.resolve(),
      clearAppData: () => Promise.resolve(),
      resetApp: () => Promise.resolve(),
      launchApp: () => Promise.resolve({ pid: 7, launchMs: 300 }),
      terminateApp: () => Promise.resolve(),
      appState: () => Promise.resolve<AppState>('foreground'),
      startRecording: (o) =>
        Promise.resolve({
          stop: () =>
            Promise.resolve({
              startedAt: '2026-12-30T10:00:00.000Z',
              durationMs: 10,
              truncated: false,
              files: [
                { path: `${o.dir}/0.mp4`, mimeType: 'video/mp4', offsetMs: 0, durationMs: 10 },
              ],
            }),
          abort: () => Promise.resolve(),
        }),
      keyboardState: () => Promise.resolve({ shown: false }),
      hideKeyboard: () => Promise.resolve({ hidden: false }),
      select: (_target, option) => {
        const first = (Array.isArray(option) ? option[0] : option) as SelectOption;
        return Promise.resolve({
          at: { x: 1, y: 1 },
          durationMs: 1,
          selected: [{ label: first.label ?? 'x', index: first.index ?? 0 }],
        });
      },
      listContexts: () => Promise.resolve([{ id: 'native', kind: 'native', attachable: true }]),
      attachContext: () => Promise.resolve(minimalSession()),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const off = session.onEvent?.((e) => events.push(e));
    for (const l of listeners)
      l({ name: 'app.crashed', time: 't', source: 'agent', data: { appId: 'a', kind: 'anr' } });
    off?.();
    expect(listeners.size).toBe(0);
    expect(events.map((e) => e.name)).toEqual(['app.crashed']);
    const recorder = await session.startRecording?.({ dir: '/tmp/r' });
    expect((await recorder?.stop())?.files[0]?.path).toBe('/tmp/r/0.mp4');
    expect((await session.select?.({ point: { x: 1, y: 1 } }, { index: 2 }))?.selected).toEqual([
      { label: 'x', index: 2 },
    ]);
  });

  it('lets a select option name exactly one of label, value or index', () => {
    const ok: SelectOption[] = [{ label: 'a' }, { value: 'b' }, { index: 0 }];
    // @ts-expect-error -- label and value together are ambiguous
    const both: SelectOption = { label: 'a', value: 'b' };
    // @ts-expect-error -- an empty option names nothing
    const none: SelectOption = {};
    expect([...ok, both, none]).toHaveLength(5);
  });

  it('keeps known app states and event names in step with protocol.md', () => {
    const md = readFileSync(
      new URL('../../../../docs/design/protocol.md', import.meta.url),
      'utf8',
    );
    const appStateRow = md.split('\n').find((line) => line.startsWith('| `app.state` |'));
    const states = [...(appStateRow?.split(/(?<!\\)\|/)[2] ?? '').matchAll(/`(\w+)`/g)].map(
      (m) => m[1],
    );
    expect(states.filter((s) => s !== 'id')).toEqual([...KNOWN_APP_STATES]);

    const events = md.slice(md.indexOf('## 8. Events'), md.indexOf('## 9. '));
    const phase1 = events
      .split('\n')
      .filter((line) => /^\| `[\w.]+`.*\| 1 \|$/.test(line))
      .flatMap((line) => [...(line.split('|')[1] ?? '').matchAll(/`([\w.]+)`/g)].map((m) => m[1]))
      // iOS alerts (IOS-4) come with the iOS driver in phase 2.
      .filter((name) => name !== 'alert.appeared' && name !== 'alert.dismissed');
    expect(phase1).toEqual([...DRIVER_EVENT_NAMES]);
  });
});
