import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkNoTokenOutput,
  checkTarget,
  currentFocus,
  describeScreen,
  checkTreeShape,
  findAnrDialog,
  anrPackage,
  mayDismissAnr,
  findByText,
  formatSummary,
  layoutSignature,
  listeningAddresses,
  needleScanner,
  nodeTapChecks,
  NODE_TAP_CHECKS,
  onHome,
  type DeviceCheckReport,
} from './device-check.js';
import type { Snapshot, UiNode } from './protocol.js';
import { summarize } from './stats.js';

/** Real Dispatcher output from the JVM run (see fixtures/README.md). */
function snapshot(): Snapshot {
  const body = JSON.parse(
    readFileSync(new URL('./fixtures/tree-get.json', import.meta.url), 'utf8'),
  ) as { result: Snapshot };
  return body.result;
}

function findIn(root: UiNode, pred: (n: UiNode) => boolean): UiNode | undefined {
  if (pred(root)) return root;
  for (const c of root.children) {
    const hit = findIn(c, pred);
    if (hit) return hit;
  }
  return undefined;
}

describe('findByText', () => {
  it('matches text or name, in document order', () => {
    const root = snapshot().root;
    expect(findByText(root, /^Sign in$/)?.role).toBe('button');
    expect(findByText(root, /^Email$/)?.role).toBe('textbox');
    expect(findByText(root, /^Nope$/)).toBeUndefined();
  });

  it('skips nodes that are not visible or off screen', () => {
    const snap = snapshot();
    const button = findIn(snap.root, (n) => n.text === 'Sign in');
    if (!button) throw new Error('fixture changed');
    button.onScreen = false;
    expect(findByText(snap.root, /^Sign in$/)).toBeUndefined();
    button.onScreen = true;
    button.visible = false;
    expect(findByText(snap.root, /^Sign in$/)).toBeUndefined();
  });
});

describe('onHome and describeScreen', () => {
  function screen(texts: string[]): Snapshot {
    const snap = snapshot();
    const button = findIn(snap.root, (n) => n.text === 'Sign in');
    if (!button) throw new Error('fixture changed');
    const window = snap.root.children[0];
    if (!window) throw new Error('fixture changed');
    window.children = texts.map((text) => ({ ...button, text, name: text, children: [] }));
    return snap;
  }

  it('tells the Settings home from the page it opens, whose title is the same text', () => {
    expect(onHome(screen(['Network & internet', 'Connected devices']))).toBe(true);
    expect(onHome(screen(['Network & internet', 'Internet', 'Airplane mode']))).toBe(false);
    expect(onHome(screen(['Apps']))).toBe(false);
  });

  it('describes windows and the first visible texts', () => {
    expect(describeScreen(screen(['a', 'b', 'c']), 2)).toBe(
      'windows [window/com.example.shop "Shop"], texts ["a", "b"]',
    );
  });
});

describe('layoutSignature', () => {
  it('changes when a visible node moves or its text changes, not for hidden nodes', () => {
    const base = layoutSignature(snapshot());
    expect(layoutSignature(snapshot())).toBe(base);

    const moved = snapshot();
    const button = findIn(moved.root, (n) => n.text === 'Sign in');
    if (!button) throw new Error('fixture changed');
    button.bounds = { ...button.bounds, y: button.bounds.y + 120 };
    expect(layoutSignature(moved)).not.toBe(base);

    const renamed = snapshot();
    const b2 = findIn(renamed.root, (n) => n.text === 'Sign in');
    if (!b2) throw new Error('fixture changed');
    b2.text = 'Log in';
    expect(layoutSignature(renamed)).not.toBe(base);

    const hidden = snapshot();
    const b3 = findIn(hidden.root, (n) => n.text === 'Sign in');
    if (!b3) throw new Error('fixture changed');
    b3.visible = false;
    const hiddenMoved = snapshot();
    const b4 = findIn(hiddenMoved.root, (n) => n.text === 'Sign in');
    if (!b4) throw new Error('fixture changed');
    b4.visible = false;
    b4.bounds = { ...b4.bounds, y: 0 };
    expect(layoutSignature(hiddenMoved)).toBe(layoutSignature(hidden));
  });
});

describe('checkTreeShape', () => {
  it('accepts a screen root with an application window of the package', () => {
    const snap = { ...snapshot(), nodeCount: 120 };
    const { problems, summary } = checkTreeShape(snap, 'com.example.shop');
    expect(problems).toEqual([]);
    expect(summary).toContain('window/application/com.example.shop');
  });

  it('reports the wrong package, a missing screen root and tiny trees', () => {
    const snap = snapshot();
    expect(checkTreeShape(snap, 'com.android.settings').problems).toEqual([
      'no application window of com.android.settings',
      'only 6 nodes',
    ]);
    const noScreen = { ...snap, nodeCount: 120, root: { ...snap.root, role: 'generic' } };
    expect(checkTreeShape(noScreen, 'com.example.shop').problems).toEqual([
      'root role is generic, expected screen',
    ]);
    const empty = { ...snap, nodeCount: 120, root: { ...snap.root, children: [] } };
    expect(checkTreeShape(empty, 'com.example.shop').problems).toContain(
      'the screen node has no window children',
    );
  });
});

describe('listeningAddresses', () => {
  const tcp = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1BBC 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10150        0 1',
    '   1: 0100007F:1BBC 0100007F:A1B2 01 00000000:00000000 00:00000000 00000000 10150        0 2',
    '   2: 00000000:1388 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3',
    '   3: 00000000000000000000000000000000:1BBC 00000000000000000000000000000000:0000 0A 0',
  ].join('\n');
  // Line 0 is what the API 29 and 34 emulators showed: the agent's 127.0.0.1 socket appears in
  // tcp6 as ::ffff:127.0.0.1. Lines 1 and 2 (::1, a global address) are made up.
  const tcp6 = [
    '  sl  local_address                         remote_address                        st',
    '   0: 0000000000000000FFFF00000100007F:1BBC 00000000000000000000000000000000:0000 0A 0',
    '   1: 00000000000000000000000001000000:1BBC 00000000000000000000000000000000:0000 0A 0',
    '   2: B80D012000000000000000000100A0FE:1BBC 00000000000000000000000000000000:0000 0A 0',
  ].join('\n');

  it('lists LISTEN sockets on the port, IPv4 decoded', () => {
    expect(listeningAddresses(tcp, 7100)).toEqual(['127.0.0.1', '::']);
    expect(listeningAddresses(tcp, 5000)).toEqual(['0.0.0.0']);
    expect(listeningAddresses(tcp, 80)).toEqual([]);
  });

  it('decodes tcp6 addresses: IPv4-mapped, ::1 and others', () => {
    expect(listeningAddresses(tcp6, 7100)).toEqual(['127.0.0.1', '::1', '2001:db8:0:0:0:0:fea0:1']);
  });
});

describe('checkNoTokenOutput', () => {
  it('accepts the failure line and code 0, plain and -r forms', () => {
    expect(
      checkNoTokenOutput(
        'PRISM_AGENT_FAILED missing or short instrumentation argument prismToken (need >= 32 characters)\nINSTRUMENTATION_CODE: 0\n',
      ),
    ).toEqual([]);
    expect(
      checkNoTokenOutput(
        'INSTRUMENTATION_RESULT: stream=PRISM_AGENT_FAILED missing prismToken\r\nINSTRUMENTATION_CODE: 0\r\n',
      ),
    ).toEqual([]);
    // The -r form with the full reason.
    expect(
      checkNoTokenOutput(
        'INSTRUMENTATION_RESULT: stream=PRISM_AGENT_FAILED missing or short instrumentation argument prismToken (need at least 32 characters)\nINSTRUMENTATION_CODE: 0\n',
      ),
    ).toEqual([]);
  });

  it('reports a missing line, a wrong reason and a wrong code', () => {
    expect(checkNoTokenOutput('INSTRUMENTATION_CODE: -1\n')).toEqual([
      'no PRISM_AGENT_FAILED line',
      'no INSTRUMENTATION_CODE: 0',
    ]);
    expect(checkNoTokenOutput('PRISM_AGENT_FAILED bad port\nINSTRUMENTATION_CODE: 0')).toEqual([
      'failure reason does not name prismToken: bad port',
    ]);
  });
});

describe('formatSummary', () => {
  it('renders steps and latency rows as Markdown', () => {
    const series = {
      roundTripMs: summarize([10, 12, 14]),
      agentMs: summarize([8, 9, 10]),
      wireBytes: summarize([900, 900, 900]),
    };
    const report: DeviceCheckReport = {
      date: '2026-12-22T00:00:00.000Z',
      device: { apiLevel: 34, osVersion: '14', model: 'sdk_gphone64_x86_64', emulator: true },
      ok: false,
      steps: [
        { name: 'tree.get', ok: true, ms: 41.26, detail: 'a | b' },
        { name: 'tap', ok: false, ms: 5, detail: 'line1\nline2' },
      ],
      measurements: {
        startupMs: 812,
        treeGet: { default: { ...series, nodeCount: summarize([100, 100, 100]) } },
        tap: series,
        findTap: { totalMs: summarize([100, 120, 140]), targetMedianMs: 300 },
        nodeTap: series,
        findNodeTap: { totalMs: summarize([150, 160, 170]), targetMedianMs: 300 },
      },
    };
    const md = formatSummary(report);
    expect(md).toContain('## Android device procedure: FAIL');
    expect(md).toContain('Device: API 34, Android 14, sdk_gphone64_x86_64, emulator true');
    expect(md).toContain('| tree.get | pass | 41.3 | a \\| b |');
    expect(md).toContain('| tap | **FAIL** | 5 | line1 line2 |');
    expect(md).toContain('| tree.get default: agent ms | 3 | 9 | 10 | 8 | 10 |');
    expect(md).toContain('| tree.get default: nodes | 3 | 100 | 100 | 100 | 100 |');
    expect(md).toContain('| action.tap: round trip ms | 3 | 12 | 14 | 10 | 14 |');
    expect(md).toContain(
      '| find + tap: total ms (target median < 300) | 3 | 120 | 140 | 100 | 140 |',
    );
    expect(md).toContain('| action.tap node target + checks: agent ms | 3 | 9 | 10 | 8 | 10 |');
    expect(md).toContain(
      '| find + node-target tap: total ms (target median < 300) | 3 | 160 | 170 | 150 | 170 |',
    );
    expect(md).toContain('| agent start-up ms | 1 | 812 | - | - | - |');
    expect(md).not.toContain('| Target |');
  });

  it('reports targets apart from the steps: met, missed as a warning, missed and enforced', () => {
    const report: DeviceCheckReport = {
      date: '2026-12-22T00:00:00.000Z',
      ok: true,
      steps: [{ name: 'latency: find + tap', ok: true, ms: 1, detail: '' }],
      measurements: {},
      targets: [
        checkTarget('find + tap median', 222.2, 300, false),
        checkTarget('find + tap median', 355.7, 300, false),
        checkTarget('find + tap median', 355.7, 300, true),
      ],
    };
    const md = formatSummary(report);
    expect(md).toContain('| Target | Measured | Limit | Result |');
    expect(md).toContain('| find + tap median | 222.2 | < 300 | met |');
    expect(md).toContain('| find + tap median | 355.7 | < 300 | **MISSED** (warning only) |');
    expect(md).toContain('| find + tap median | 355.7 | < 300 | **MISSED** (fails the run) |');

    const withDialogs = formatSummary({
      ...report,
      systemDialogs: ['"X isn\'t responding" dismissed with Wait; ANR in x'],
    });
    expect(withDialogs).toContain(
      'System ANR dialogs dismissed (from the emulator, not the agent): 1',
    );
    expect(withDialogs).toContain('- "X isn\'t responding" dismissed with Wait; ANR in x');
  });
});

describe('needleScanner', () => {
  it('finds the needle inside a chunk and across chunk boundaries, and counts lines', () => {
    const inside = needleScanner('tok123');
    inside.push('a\nb tok123 c\n');
    expect(inside.found).toBe(true);
    const split = needleScanner('tok123');
    for (const c of ['line one\nxx to', 'k1', '23 yy\n', 'last']) split.push(c);
    expect(split.found).toBe(true);
    expect(split.lines).toBe(3);
  });

  it('does not report a needle that never appears whole', () => {
    const s = needleScanner('tok123');
    for (const c of ['tok12', '\n', 'ok123', 'tok', '12', '4']) s.push(c);
    expect(s.found).toBe(false);
    expect(needleScanner('x').lines).toBe(0);
  });
});

describe('nodeTapChecks', () => {
  it('sends every check, with stableMs 0 only after a settled snapshot (protocol.md §9.3)', () => {
    expect(nodeTapChecks({ idle: { settled: true, waitedMs: 50 } })).toEqual({
      ...NODE_TAP_CHECKS,
      stableMs: 0,
    });
    expect(nodeTapChecks({ idle: { settled: false, waitedMs: 200 } })).toBe(NODE_TAP_CHECKS);
    expect(nodeTapChecks({})).toBe(NODE_TAP_CHECKS);
    expect(NODE_TAP_CHECKS).toMatchObject({
      visible: true,
      enabled: true,
      onScreen: true,
      unobscured: true,
    });
  });
});

describe('checkTarget', () => {
  it('is met only strictly below the limit, and never without a measurement', () => {
    expect(checkTarget('t', 299.9, 300, false).met).toBe(true);
    expect(checkTarget('t', 300, 300, false).met).toBe(false);
    expect(checkTarget('t', 355.7, 300, true)).toEqual({
      name: 't',
      value: 355.7,
      limit: 300,
      met: false,
      enforced: true,
    });
    expect(checkTarget('t', NaN, 300, false).met).toBe(false);
  });
});

describe('findAnrDialog', () => {
  /** The fixture plus a system_server window shaped like the API 34 ANR dialog seen in CI. */
  function withAnr(title: string, buttons: string[], pkg = 'android'): Snapshot {
    const snap = snapshot();
    const app = snap.root.children[0];
    const button = findIn(snap.root, (n) => n.text === 'Sign in');
    if (!app || !button) throw new Error('fixture changed');
    snap.root.children.push({
      ...app,
      id: 'anr',
      name: title,
      raw: { ...app.raw, package: pkg, windowType: 'system' },
      children: [
        { ...button, id: 't', role: 'text', text: title, name: title, children: [] },
        ...buttons.map((b, i) => ({ ...button, id: `b${i}`, text: b, name: b, children: [] })),
      ],
    });
    return snap;
  }

  it('finds the dialog and its Wait button', () => {
    const anr = findAnrDialog(withAnr("Pixel Launcher isn't responding", ['Close app', 'Wait']));
    expect(anr?.title).toBe("Pixel Launcher isn't responding");
    expect(anr?.wait?.text).toBe('Wait');
  });

  it('accepts the typographic apostrophe and reports a missing Wait button', () => {
    const anr = findAnrDialog(withAnr('Settings isn\u2019t responding', ['Close app']));
    expect(anr?.title).toBe('Settings isn\u2019t responding');
    expect(anr?.wait).toBeUndefined();
  });

  it('ignores app windows and screens without a dialog', () => {
    expect(findAnrDialog(snapshot())).toBeUndefined();
    expect(
      findAnrDialog(withAnr("Pixel Launcher isn't responding", ['Wait'], 'com.example.shop')),
    ).toBeUndefined();
  });
});

describe('anrPackage and mayDismissAnr', () => {
  const focus = (w: string) => `  mCurrentFocus=Window{9f0 u0 ${w}}\n`;
  const logcat =
    '12-30 10:00:00.000  500  520 E ActivityManager: ANR in com.google.android.apps.nexuslauncher\n' +
    '12-30 10:00:00.000  500  520 E ActivityManager: PID: 1234\n';

  it('names the package from the focused ANR window, then from logcat', () => {
    expect(anrPackage(focus('Application Not Responding: com.android.settings'), logcat)).toBe(
      'com.android.settings',
    );
    expect(anrPackage(focus('com.android.settings/.Settings'), logcat)).toBe(
      'com.google.android.apps.nexuslauncher',
    );
    expect(
      anrPackage(
        '',
        `${logcat}x E ActivityManager: ANR in io.prismtest.agent (io.prismtest.agent/.X)\n`,
      ),
    ).toBe('io.prismtest.agent');
    expect(anrPackage('  mCurrentFocus=null', '')).toBeUndefined();
  });

  it('dismisses only ANRs of other packages', () => {
    expect(mayDismissAnr('com.google.android.apps.nexuslauncher')).toBe(true);
    expect(mayDismissAnr('com.android.systemui')).toBe(true);
    expect(mayDismissAnr('com.android.settings')).toBe(false);
    expect(mayDismissAnr('io.prismtest.agent')).toBe(false);
    expect(mayDismissAnr('io.prismtest.agent:remote')).toBe(false);
    expect(mayDismissAnr(undefined)).toBe(false);
  });
});

describe('currentFocus', () => {
  it('reads the focused window from dumpsys window', () => {
    expect(
      currentFocus(
        '  mCurrentFocus=Window{5c1e2a7 u0 com.google.android.apps.nexuslauncher/com.google.android.apps.nexuslauncher.NexusLauncherActivity}\n',
      ),
    ).toBe(
      'com.google.android.apps.nexuslauncher/com.google.android.apps.nexuslauncher.NexusLauncherActivity',
    );
    expect(
      currentFocus(
        '  mCurrentFocus=Window{9f0 u0 Application Not Responding: com.google.android.apps.nexuslauncher}',
      ),
    ).toBe('Application Not Responding: com.google.android.apps.nexuslauncher');
    expect(currentFocus('  mCurrentFocus=null')).toBeUndefined();
  });
});
