import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  FINAL_NOT_INTERACTABLE_REASONS,
  HOST_ERROR_CODES,
  KNOWN_APP_STATES,
  KNOWN_CAPABILITIES,
  KNOWN_ERROR_CODES,
  KNOWN_EVENT_SOURCES,
  KNOWN_IMAGE_FORMATS,
  KNOWN_NATIVE_ENGINES,
  KNOWN_ORIENTATIONS,
  KNOWN_PLATFORMS,
  KNOWN_ROLES,
  NOT_INTERACTABLE_REASONS,
  PROTOCOL_VERSION,
  PrismError,
  type FindResult,
  type UiSnapshot,
  type WebViewDescriptor,
  type WireContextListResult,
  type WireFailure,
  type WireRequest,
  type WireSuccess,
} from '../index.js';

/**
 * These tests keep the TypeScript constants in step with the machine-readable
 * protocol schema, and type-check the worked examples of protocol.md §12
 * against the host-side types. §12.2 and §12.3 are copied verbatim and
 * compared with the JSON blocks in protocol.md, so an edit to either side
 * fails here.
 */

interface SchemaEnum {
  enum: unknown[];
}
interface ProtocolSchema {
  $id: string;
  $defs: Record<string, unknown>;
}

const docsDir = new URL('../../../../docs/design/', import.meta.url);
const schema = JSON.parse(
  readFileSync(new URL('protocol.schema.json', docsDir), 'utf8'),
) as ProtocolSchema;
const protocolMd = readFileSync(new URL('protocol.md', docsDir), 'utf8');

function knownValues(name: string): unknown[] {
  const def = schema.$defs[name] as SchemaEnum | undefined;
  if (def === undefined) {
    throw new Error(`protocol.schema.json has no $defs.${name}; update this test with the schema.`);
  }
  return def.enum;
}

/** Parses the first ```json block after the `### <section>` heading of protocol.md. */
function exampleJson(section: string): unknown {
  const heading = protocolMd.indexOf(`### ${section}`);
  const start = protocolMd.indexOf('```json\n', heading);
  const end = protocolMd.indexOf('```', start + '```json\n'.length);
  if (heading < 0 || start < 0 || end < 0) {
    throw new Error(`protocol.md has no JSON example under "### ${section}"; update this test.`);
  }
  return JSON.parse(protocolMd.slice(start + '```json\n'.length, end));
}

describe('protocol schema sync', () => {
  it('implements the schema version', () => {
    expect(schema.$id).toBe(`urn:prismtest:protocol:${PROTOCOL_VERSION}`);
  });

  it.each<[string, readonly unknown[]]>([
    ['KnownRole', KNOWN_ROLES],
    ['KnownErrorCode', KNOWN_ERROR_CODES],
    ['KnownPlatform', KNOWN_PLATFORMS],
    ['KnownOrientation', KNOWN_ORIENTATIONS],
    ['KnownImageFormat', KNOWN_IMAGE_FORMATS],
    ['KnownEventSource', KNOWN_EVENT_SOURCES],
    ['KnownNativeEngine', KNOWN_NATIVE_ENGINES],
    ['KnownCapability', KNOWN_CAPABILITIES],
    ['KnownAppState', KNOWN_APP_STATES],
  ])('lists the same values as %s, in the same order', (name, values) => {
    expect([...values]).toEqual(knownValues(name));
  });

  it('defines the 1.1 context.list shapes with the fields of the core types', () => {
    // Required<> makes this literal name every field of the core type, and the
    // excess-property check rejects any field the type does not have, so its
    // keys are the type's keys.
    const everyField: Required<WebViewDescriptor> = {
      nodeId: 'n14',
      snapshotId: 'k7q2xm4p.s-31',
      bounds: { x: 0, y: 80, width: 411, height: 786 },
      pid: 4211,
      appId: 'com.example.shop',
      onScreen: true,
    };
    const descriptor = schema.$defs['WebViewDescriptor'] as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(Object.keys(descriptor.properties).sort()).toEqual(Object.keys(everyField).sort());
    expect(descriptor.required.sort()).toEqual(['appId', 'bounds', 'nodeId', 'snapshotId']);

    const everyResultField: Required<WireContextListResult> = {
      snapshotId: 'k7q2xm4p.s-31',
      webviews: [everyField],
    };
    const result = schema.$defs['ContextListResult'] as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(Object.keys(result.properties).sort()).toEqual(Object.keys(everyResultField).sort());
    expect(result.required.sort()).toEqual(['snapshotId', 'webviews']);

    const snapshot = schema.$defs['Snapshot'] as {
      required: string[];
      properties: Record<string, unknown>;
    };
    const attempts: Pick<Required<UiSnapshot>, 'captureAttempts'> = { captureAttempts: 2 };
    expect(Object.keys(snapshot.properties)).toContain(Object.keys(attempts)[0]);
    expect(snapshot.required).not.toContain('captureAttempts');
  });

  it('lists every capability in the normative table of protocol.md §5.4', () => {
    const section = protocolMd.slice(
      protocolMd.indexOf('### 5.4 Capabilities'),
      protocolMd.indexOf('## 6. Message envelope'),
    );
    const names = [...section.matchAll(/^\| `([a-z]+\.[A-Za-z.]+)` \|/gm)].map((m) => m[1]);
    expect(names).toEqual([...KNOWN_CAPABILITIES]);
  });

  it('allows offset only on tap and double tap, as the §7.1 table says', () => {
    const request = schema.$defs['Request'] as { allOf: { if?: unknown; then?: unknown }[] };
    const withOffset = request.allOf
      .filter((rule) => JSON.stringify(rule.then).includes('"offset"'))
      .map((rule) => rule.if);
    expect(withOffset).toEqual([
      { properties: { cmd: { pattern: String.raw`^action\.(tap|doubleTap)$` } } },
    ]);
  });

  it('lists every error code in the table of protocol.md §6.3, in the same order', () => {
    const section = protocolMd.slice(
      protocolMd.indexOf('### 6.3 Error codes'),
      protocolMd.indexOf('## 7. Command set v1'),
    );
    const codes = [...section.matchAll(/^\| `([a-z]+(?:-[a-z]+)*)` \|/gm)].map((m) => m[1]);
    expect(codes).toEqual([...KNOWN_ERROR_CODES]);
  });

  it('keeps host-only error codes out of the protocol and documents them in §6.3', () => {
    const section = protocolMd.slice(
      protocolMd.indexOf('### 6.3 Error codes'),
      protocolMd.indexOf('## 7. Command set v1'),
    );
    const wire: readonly string[] = KNOWN_ERROR_CODES;
    for (const code of Object.values(HOST_ERROR_CODES)) {
      expect(wire.includes(code)).toBe(false);
      expect(knownValues('KnownErrorCode').includes(code)).toBe(false);
      expect(section).toContain(`\`${code}\``);
    }
  });

  it('follows the reason precedence of protocol.md §9.2, then the reasons outside it', () => {
    const section = protocolMd.slice(
      protocolMd.indexOf('**Reason precedence.**'),
      protocolMd.indexOf('### 9.3 '),
    );
    const ordered = [...section.matchAll(/^\d+\. `([a-z-]+)`/gm)].map((m) => m[1]);
    expect(ordered).toEqual(NOT_INTERACTABLE_REASONS.slice(0, ordered.length));
    expect(NOT_INTERACTABLE_REASONS.slice(ordered.length)).toEqual([
      'outside-within',
      'not-editable',
      'keyboard-unavailable',
    ]);
  });

  it('lists the non-retryable reasons of the not-interactable row of protocol.md §6.3', () => {
    const row = protocolMd.split('\n').find((line) => line.startsWith('| `not-interactable` |'));
    const cell = row?.split(' | ')[2] ?? '';
    const match = /^true, except (.+) \(false\)$/.exec(cell);
    expect(match).not.toBeNull();
    const listed = [...(match?.[1] ?? '').matchAll(/`([a-z-]+)`/g)].map((m) => m[1]);
    expect(listed.length).toBeGreaterThan(0);
    expect([...FINAL_NOT_INTERACTABLE_REASONS].sort()).toEqual(listed.sort());
  });

  it('lists the same not-interactable reasons as KnownNotInteractableReason', () => {
    // Order differs on purpose: ours is the precedence order of protocol.md §9.2.
    expect([...NOT_INTERACTABLE_REASONS].sort()).toEqual(
      [...knownValues('KnownNotInteractableReason')].sort(),
    );
  });
});

// protocol.md §12.2, verbatim.
const example122: WireSuccess<UiSnapshot> = {
  v: '1.0',
  id: 'r-7',
  ok: true,
  result: {
    snapshotId: 'k7q2xm4p.s-3',
    capturedAt: '2026-11-27T10:15:04.502Z',
    platform: 'android',
    screen: {
      width: 360,
      height: 800,
      scale: 3,
      rotation: 0,
      orientation: 'portrait',
      insets: { top: 24, right: 0, bottom: 48, left: 0 },
    },
    idle: { settled: true, waitedMs: 120 },
    nodeCount: 6,
    truncated: false,
    root: {
      id: 'n0',
      role: 'screen',
      name: null,
      text: null,
      value: null,
      testId: null,
      nativeType: 'prism.Screen',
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
      children: [
        {
          id: 'n1',
          role: 'window',
          name: 'Shop',
          text: null,
          value: null,
          testId: null,
          nativeType: 'prism.Window',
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
          raw: {
            package: 'com.example.shop',
            windowId: 12,
            windowType: 'application',
            displayId: 0,
          },
          children: [
            {
              id: 'n2',
              role: 'generic',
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
              raw: { className: 'android.widget.FrameLayout', package: 'com.example.shop' },
              children: [
                {
                  id: 'n3',
                  role: 'textbox',
                  name: 'Email',
                  text: null,
                  value: 'ada@example.com',
                  testId: 'com.example.shop:id/email',
                  nativeType: 'android.widget.EditText',
                  bounds: { x: 16, y: 300, width: 328, height: 56 },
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
                  hint: 'Email',
                  raw: {
                    resourceId: 'com.example.shop:id/email',
                    className: 'android.widget.EditText',
                    clickable: true,
                    editable: true,
                    boundsPx: [48, 900, 1032, 1068],
                  },
                  children: [],
                },
                {
                  id: 'n4',
                  role: 'textbox',
                  name: 'Password',
                  text: null,
                  value: null,
                  testId: 'com.example.shop:id/password',
                  nativeType: 'android.widget.EditText',
                  bounds: { x: 16, y: 372, width: 328, height: 56 },
                  visible: true,
                  onScreen: true,
                  enabled: true,
                  focused: true,
                  selected: false,
                  checked: null,
                  scrollable: false,
                  password: true,
                  webContent: false,
                  context: 'native',
                  raw: {
                    resourceId: 'com.example.shop:id/password',
                    className: 'android.widget.EditText',
                    editable: true,
                  },
                  children: [],
                },
                {
                  id: 'n5',
                  role: 'button',
                  name: 'Sign in',
                  text: 'Sign in',
                  value: null,
                  testId: 'com.example.shop:id/sign_in',
                  nativeType: 'android.widget.Button',
                  bounds: { x: 16, y: 500, width: 328, height: 48 },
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
                  raw: {
                    resourceId: 'com.example.shop:id/sign_in',
                    className: 'android.widget.Button',
                    clickable: true,
                    boundsPx: [48, 1500, 1032, 1644],
                  },
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
  },
  timing: { startedAt: '2026-11-27T10:15:04.380Z', durationMs: 122 },
};

// protocol.md §12.3, verbatim.
const example123: UiSnapshot = {
  snapshotId: 'p3m7tz2a.s-9',
  capturedAt: '2026-11-27T10:20:11.090Z',
  platform: 'ios',
  screen: {
    width: 393,
    height: 852,
    scale: 3,
    rotation: 0,
    orientation: 'portrait',
    insets: { top: 59, right: 0, bottom: 34, left: 0 },
  },
  nodeCount: 5,
  truncated: false,
  root: {
    id: 'n0',
    role: 'screen',
    name: null,
    text: null,
    value: null,
    testId: null,
    nativeType: 'prism.Screen',
    bounds: { x: 0, y: 0, width: 393, height: 852 },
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
    children: [
      {
        id: 'n1',
        role: 'application',
        name: 'Shop',
        text: null,
        value: null,
        testId: null,
        nativeType: 'XCUIElementTypeApplication',
        bounds: { x: 0, y: 0, width: 393, height: 852 },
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
        raw: { elementType: 2, label: 'Shop', source: 'app' },
        children: [
          {
            id: 'n2',
            role: 'switch',
            name: 'Remember me',
            text: null,
            value: null,
            testId: 'rememberMe',
            nativeType: 'XCUIElementTypeSwitch',
            bounds: { x: 24, y: 440, width: 345, height: 31 },
            visible: true,
            onScreen: true,
            enabled: true,
            focused: false,
            selected: false,
            checked: true,
            scrollable: false,
            password: false,
            webContent: false,
            context: 'native',
            raw: { elementType: 40, identifier: 'rememberMe', label: 'Remember me', value: '1' },
            children: [],
          },
          {
            id: 'n3',
            role: 'button',
            name: 'Sign in',
            text: 'Sign in',
            value: null,
            testId: 'signInButton',
            nativeType: 'XCUIElementTypeButton',
            bounds: { x: 24, y: 500, width: 345, height: 50 },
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
            raw: { elementType: 9, identifier: 'signInButton', label: 'Sign in' },
            children: [
              {
                id: 'n4',
                role: 'text',
                name: 'Sign in',
                text: 'Sign in',
                value: null,
                testId: null,
                nativeType: 'XCUIElementTypeStaticText',
                bounds: { x: 160, y: 514, width: 73, height: 22 },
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
                raw: { elementType: 48, label: 'Sign in' },
                children: [],
              },
            ],
          },
        ],
      },
    ],
  },
};

/** Parses every ```json block between the `### <section>` heading and the next heading. */
function exampleBlocks(section: string): unknown[] {
  const heading = protocolMd.indexOf(`### ${section}`);
  const next = protocolMd.indexOf('\n### ', heading + 4);
  const text = protocolMd.slice(heading, next < 0 ? undefined : next);
  return [...text.matchAll(/```json\n([\s\S]*?)```/g)].map(
    (m) => JSON.parse(m[1] ?? '') as unknown,
  );
}

describe('protocol.md worked examples', () => {
  it('§12.6: a context.list exchange fits WireRequest and WireSuccess<WireContextListResult>, verbatim', () => {
    const exchange: [WireRequest<Record<string, never>>, WireSuccess<WireContextListResult>] = [
      { v: '1.1', id: 'r-40', session: 'k7q2xm4p.sess-1', cmd: 'context.list', params: {} },
      {
        v: '1.1',
        id: 'r-40',
        ok: true,
        result: {
          snapshotId: 'k7q2xm4p.s-31',
          webviews: [
            {
              nodeId: 'n14',
              snapshotId: 'k7q2xm4p.s-31',
              bounds: { x: 0, y: 80, width: 411, height: 786 },
              appId: 'com.example.shop',
              onScreen: true,
            },
          ],
        },
        timing: { startedAt: '2026-12-30T10:00:01.200Z', durationMs: 21 },
      },
    ];
    expect(exampleBlocks('12.6')).toEqual(exchange);
    for (const w of exchange[1].result.webviews) {
      expect(w.snapshotId).toBe(exchange[1].result.snapshotId);
    }
  });

  it('§12.2: the Android tree.get response fits WireSuccess<UiSnapshot>, verbatim', () => {
    expect(example122).toEqual(exampleJson('12.2'));
  });

  it('§12.3: the iOS snapshot fits UiSnapshot, verbatim', () => {
    expect(example123).toEqual(exampleJson('12.3'));
  });

  it('§12.4: an element.find response fits WireSuccess<FindResult>', () => {
    const response: WireSuccess<FindResult> = {
      v: '1.0',
      id: 'r-12',
      ok: true,
      result: {
        snapshotId: 'k7q2xm4p.s-4',
        total: 1,
        truncated: false,
        searched: 6,
        idle: { settled: true, waitedMs: 50 },
        matches: [
          {
            node: {
              id: 'n5',
              role: 'button',
              name: 'Sign in',
              text: 'Sign in',
              value: null,
              testId: 'com.example.shop:id/sign_in',
              nativeType: 'android.widget.Button',
              bounds: { x: 16, y: 500, width: 328, height: 48 },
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
              childCount: 0,
            },
            path: [0, 0, 2],
            siblingCount: 3,
            ancestors: [
              { role: 'screen', nativeType: 'prism.Screen', testId: null, name: null, index: 0 },
              { role: 'window', nativeType: 'prism.Window', testId: null, name: 'Shop', index: 0 },
              {
                role: 'generic',
                nativeType: 'android.widget.FrameLayout',
                testId: null,
                name: null,
                index: 0,
              },
            ],
          },
        ],
      },
      timing: { startedAt: '2026-11-27T10:15:05.010Z', durationMs: 93, implicitWaitMs: 0 },
    };
    expect(response.result.matches[0]?.node.childCount).toBe(0);
  });

  it('§12.5: a stale-node failure converts to a PrismError that keeps its details', () => {
    const response: WireFailure = {
      v: '1.0',
      id: 'r-30',
      ok: false,
      error: {
        code: 'stale-node',
        message:
          'Node n17 from snapshot k7q2xm4p.s-6 now shows different content (text "Order #1041" became "Order #1057"), probably a recycled list row. Re-find the element.',
        retryable: true,
        details: {
          expected: { role: 'listitem', name: 'Order #1041' },
          actual: { role: 'listitem', name: 'Order #1057' },
        },
      },
      timing: { startedAt: '2026-11-27T10:15:12.020Z', durationMs: 9 },
    };
    const error = PrismError.fromWire(response.error);
    expect(error.code).toBe('stale-node');
    expect(error.retryable).toBe(true);
    expect(error.details['actual']).toEqual({ role: 'listitem', name: 'Order #1057' });
  });
});
