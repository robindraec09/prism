/**
 * Scripted P0-09 device procedure (P0-21), for CI emulators and local devices:
 *
 * ```
 * node packages/android/dist/device-check.js --agent-apk <agent-debug.apk> \
 *   [--serial emulator-5554] [--iterations 30] [--out results.json] [--summary summary.md] \
 *   [--fail-on-target]
 * ```
 *
 * Runs on the Settings app, which every emulator image has. Steps, each reported pass/fail:
 * install the agent APK, check the instrumentation is listed, check a start without a token fails
 * cleanly, start the agent (`am instrument`, ready line, `adb forward`, `hello`), check the app under
 * test kept running, `tree.get`, the §11 transport checks, a tap that must open a Settings page,
 * a node-target tap with every check followed by `stale-node` once the screen changed (P1-27),
 * latency series (`tree.get`, find + tap), the token never in logcat, and stop. Exits non-zero when
 * any step fails. The PRD speed target (find + tap median < 300 ms) is reported separately as met or
 * MISSED; a miss is a warning unless `--fail-on-target` is given. See
 * docs/design/android-agent.md §5 for the results.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  Adb,
  AGENT_INSTRUMENTATION,
  AGENT_PACKAGE,
  DEFAULT_DEVICE_PORT,
  LEGACY_TEST_PACKAGE,
  parseFailedLine,
} from './adb.js';
import type { CallStats } from './client.js';
import { launchAgent, type LauncherAdb, type RunningAgent } from './launcher.js';
import {
  AgentError,
  type ActionResult,
  type Checks,
  type Snapshot,
  type UiNode,
} from './protocol.js';
import { summarize, type Summary } from './stats.js';
import { centerOf, walk } from './tree.js';

/** Package of the app the procedure drives. */
export const SETTINGS_PACKAGE = 'com.android.settings';
/** Settings home entry that is tapped. Same title on API 29 and 34. */
export const HOME_ENTRY = /^Network (&|and) internet$/i;
/** Text on the page that {@link HOME_ENTRY} opens, on API 29 and 34. */
export const DETAIL_ENTRY = /^Airplane mode$/i;
/** The checks of the host's one-round-trip path (protocol.md §9.3), sent with node-target taps. */
export const NODE_TAP_CHECKS: Checks = {
  visible: true,
  enabled: true,
  onScreen: true,
  unobscured: true,
  stableMs: 50,
};

/**
 * Searches a stream for `needle` without keeping it in memory: feed it chunks in order, and it
 * remembers whether the needle appeared (also across chunk boundaries) and counts lines.
 *
 * @example
 * ```ts
 * const s = needleScanner('secret');
 * s.push('…sec');
 * s.push('ret…\n');
 * s.found; // true
 * ```
 */
export function needleScanner(needle: string): {
  push(chunk: string): void;
  readonly found: boolean;
  readonly lines: number;
} {
  let tail = '';
  let found = false;
  let newlines = 0;
  let any = false;
  return {
    push(chunk: string) {
      if (chunk === '') return;
      any = true;
      for (let i = chunk.indexOf('\n'); i !== -1; i = chunk.indexOf('\n', i + 1)) newlines++;
      if (!found && needle !== '') {
        const text = tail + chunk;
        if (text.includes(needle)) found = true;
        tail = text.slice(Math.max(0, text.length - (needle.length - 1)));
      }
    },
    get found() {
      return found;
    },
    get lines() {
      return any ? newlines + 1 : 0;
    },
  };
}

/** Runs a command and scans its stdout with {@link needleScanner}; rejects if it fails. */
function scanCommand(
  file: string,
  args: readonly string[],
  needle: string,
  timeoutMs: number,
): Promise<{ found: boolean; lines: number }> {
  return new Promise((resolve, reject) => {
    const scanner = needleScanner(needle);
    const child = spawn(file, [...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (c: string) => scanner.push(c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => {
      if (stderr.length < 4096) stderr += c;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // Never echo the needle: it is a secret.
      if (code !== 0)
        reject(
          new Error(
            `adb ${args.filter((a) => a !== needle).join(' ')} exited with ${signal ?? String(code)}: ${stderr.split(needle).join('***').trim()}`,
          ),
        );
      else resolve({ found: scanner.found, lines: scanner.lines });
    });
  });
}

/**
 * The checks for a node-target tap on `snap`: {@link NODE_TAP_CHECKS}, with `stableMs: 0` when
 * the snapshot's settle reached idle (protocol.md §9.3: a settled find already shows the layout
 * is stable).
 *
 * @example
 * ```ts
 * await client.tapNode({ snapshotId: snap.snapshotId, nodeId }, { checks: nodeTapChecks(snap) });
 * ```
 */
export function nodeTapChecks(snap: Pick<Snapshot, 'idle'>): Checks {
  return snap.idle?.settled === true ? { ...NODE_TAP_CHECKS, stableMs: 0 } : NODE_TAP_CHECKS;
}

/**
 * Whether the snapshot shows the Settings home: {@link HOME_ENTRY} is there and
 * {@link DETAIL_ENTRY} is not. The page {@link HOME_ENTRY} opens has the same text as its title,
 * so the entry alone does not tell the two screens apart.
 *
 * @example
 * ```ts
 * if (!onHome(snapshot)) await adb.shell(['input', 'keyevent', 'KEYCODE_BACK']);
 * ```
 */
export function onHome(snapshot: Snapshot): boolean {
  return (
    findByText(snapshot.root, HOME_ENTRY) !== undefined &&
    findByText(snapshot.root, DETAIL_ENTRY) === undefined
  );
}

/**
 * How many find + tap iterations another app's window may interrupt before the step fails. Each
 * one is reported and run again.
 */
export const MAX_INTERRUPTIONS = 3;

/** One step of the procedure. */
export interface StepResult {
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
}

/**
 * First native node whose `text` or `name` matches `pattern`, in document order.
 *
 * @example
 * ```ts
 * findByText(snapshot.root, /^Network & internet$/);
 * ```
 */
export function findByText(root: UiNode, pattern: RegExp): UiNode | undefined {
  for (const node of walk(root)) {
    if (node.webContent || !node.visible || !node.onScreen) continue;
    if (
      (node.text !== null && pattern.test(node.text)) ||
      (node.name !== null && pattern.test(node.name))
    )
      return node;
  }
  return undefined;
}

/**
 * Checks the shape protocol.md §2.2 and §2.7 require of an Android snapshot: a `screen` root whose
 * children are window nodes, one of them an application window of `appPackage`. Returns the
 * problems found (empty when the shape is right) and a short description.
 *
 * @example
 * ```ts
 * const { problems, summary } = checkTreeShape(snapshot, 'com.android.settings');
 * ```
 */
export function checkTreeShape(
  snapshot: Snapshot,
  appPackage: string,
): { problems: string[]; summary: string } {
  const problems: string[] = [];
  const { root } = snapshot;
  if (root.role !== 'screen') problems.push(`root role is ${root.role}, expected screen`);
  const windows = root.children.map((w) => ({
    role: w.role,
    type: typeof w.raw?.['windowType'] === 'string' ? (w.raw['windowType'] as string) : '?',
    pkg: typeof w.raw?.['package'] === 'string' ? (w.raw['package'] as string) : '?',
  }));
  if (windows.length === 0) problems.push('the screen node has no window children');
  const notWindows = windows.filter((w) => !['window', 'dialog', 'keyboard'].includes(w.role));
  if (notWindows.length > 0)
    problems.push(
      `screen children that are not windows: ${notWindows.map((w) => w.role).join(', ')}`,
    );
  if (!windows.some((w) => w.type === 'application' && w.pkg === appPackage))
    problems.push(`no application window of ${appPackage}`);
  if (snapshot.nodeCount < 10) problems.push(`only ${snapshot.nodeCount} nodes`);
  const summary =
    `${snapshot.nodeCount} nodes, screen ${snapshot.screen.width}x${snapshot.screen.height} dp ` +
    `@${snapshot.screen.scale}x, windows: ${windows.map((w) => `${w.role}/${w.type}/${w.pkg}`).join(', ')}`;
  return { problems, summary };
}

/**
 * Decodes a `/proc/net/tcp6` address (four 32-bit words, each in host byte order, little-endian
 * on x86 and ARM): IPv4-mapped addresses as `a.b.c.d`, `::` and `::1`, else eight hex groups.
 */
function decodeIpv6(hex: string): string {
  const bytes: number[] = [];
  for (const word of hex.match(/.{8}/g) ?? []) {
    bytes.push(...(word.match(/../g) ?? []).map((b) => parseInt(b, 16)).reverse());
  }
  const zeroUpTo = (n: number): boolean => bytes.slice(0, n).every((b) => b === 0);
  if (zeroUpTo(10) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12).join('.');
  if (zeroUpTo(16)) return '::';
  if (zeroUpTo(15) && bytes[15] === 1) return '::1';
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2)
    groups.push((((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0)).toString(16));
  return groups.join(':');
}

/**
 * Local addresses listening on `port` in `/proc/net/tcp` and `/proc/net/tcp6` output. IPv4 and
 * IPv4-mapped IPv6 addresses come out as `a.b.c.d` (a Java socket bound to 127.0.0.1 on a
 * dual-stack device shows up in `tcp6` as `::ffff:127.0.0.1`).
 *
 * @example
 * ```ts
 * listeningAddresses('  0: 0100007F:1BBC 00000000:0000 0A ...', 7100); // ['127.0.0.1']
 * ```
 */
export function listeningAddresses(procNetTcp: string, port: number): string[] {
  const out: string[] = [];
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  for (const line of procNetTcp.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    // sl local_address rem_address st ...; st 0A is LISTEN.
    const local = cols[1];
    if (cols[3] !== '0A' || local === undefined) continue;
    const [addr, p] = local.split(':');
    if (p?.toUpperCase() !== hexPort || addr === undefined) continue;
    if (addr.length === 8) {
      // Little-endian IPv4.
      const bytes = addr.match(/../g)?.map((b) => parseInt(b, 16)) ?? [];
      out.push(bytes.reverse().join('.'));
    } else if (addr.length === 32) {
      out.push(decodeIpv6(addr));
    } else {
      out.push(addr);
    }
  }
  return out;
}

/**
 * Short description of what is on screen, for failure messages: each window and the first
 * visible texts.
 *
 * @example
 * ```ts
 * throw new Error(`button not found; on screen: ${describeScreen(snapshot)}`);
 * ```
 */
export function describeScreen(snapshot: Snapshot, maxTexts = 12): string {
  const windows = snapshot.root.children.map((w) => {
    const pkg = typeof w.raw?.['package'] === 'string' ? w.raw['package'] : '?';
    return `${w.role}/${pkg}${w.name !== null ? ` "${w.name}"` : ''}`;
  });
  const texts: string[] = [];
  for (const node of walk(snapshot.root)) {
    if (texts.length >= maxTexts) break;
    if (node.visible && node.onScreen && node.text !== null && node.text.trim() !== '')
      texts.push(JSON.stringify(node.text));
  }
  return `windows [${windows.join(', ')}], texts [${texts.join(', ')}]`;
}

/**
 * Checks the output of a start without a token, run with `am instrument -w -r` (design note §7
 * step 2): the agent must print its failure line naming `prismToken` and end with
 * `INSTRUMENTATION_CODE: 0` (`RESULT_CANCELED`). Plain `-w` output carries no code line.
 *
 * @example
 * ```ts
 * checkNoTokenOutput(
 *   'INSTRUMENTATION_RESULT: stream=PRISM_AGENT_FAILED missing ... prismToken\nINSTRUMENTATION_CODE: 0\n',
 * );
 * // [] (no problems)
 * ```
 */
export function checkNoTokenOutput(output: string): string[] {
  const problems: string[] = [];
  const reason = output
    .split(/\r?\n/)
    .map((l) => parseFailedLine(l))
    .find((r) => r !== undefined);
  if (reason === undefined) problems.push('no PRISM_AGENT_FAILED line');
  else if (!reason.includes('prismToken'))
    problems.push(`failure reason does not name prismToken: ${reason}`);
  if (!/INSTRUMENTATION_CODE: 0\b/.test(output)) problems.push('no INSTRUMENTATION_CODE: 0');
  return problems;
}

/** Latency series of a sample of calls. */
export interface CallSeries {
  roundTripMs: Summary;
  agentMs: Summary;
  wireBytes: Summary;
}

/** Summarises the stats of a sample of calls. */
export function callSeries(stats: readonly CallStats[]): CallSeries {
  return {
    roundTripMs: summarize(stats.map((s) => s.roundTripMs)),
    agentMs: summarize(stats.map((s) => s.timing?.durationMs ?? NaN)),
    wireBytes: summarize(stats.map((s) => s.wireBytes)),
  };
}

/** What the procedure reports. */
export interface DeviceCheckReport {
  date: string;
  device?: Record<string, unknown>;
  steps: StepResult[];
  measurements: Record<string, unknown>;
  /** Speed targets, reported apart from the steps (see {@link checkTarget}). */
  targets?: TargetResult[];
  /**
   * System "isn't responding" dialogs that appeared during the run and were dismissed with "Wait"
   * (see {@link findAnrDialog}). Only dialogs for other packages are dismissed (see
   * {@link mayDismissAnr}); they come from the emulator, not the agent, but are reported.
   */
  systemDialogs?: string[];
  ok: boolean;
}

/** How many system ANR dialogs one run may dismiss before it fails. */
export const MAX_ANR_DISMISSALS = 3;

/** A system "isn't responding" dialog found in a snapshot. */
export interface AnrDialog {
  /** The dialog title, for example "Pixel Launcher isn't responding". */
  title: string;
  /** The "Wait" button, which keeps the app running. */
  wait: UiNode | undefined;
}

const ANR_TITLE = /(isn['’]t|is not) responding/i;

/**
 * Finds a system ANR dialog: a window of the `android` package (system_server) whose title or text
 * says that an app "isn't responding". The agent never dismisses one on its own; the device
 * procedure taps its "Wait" button and reports it.
 *
 * @example
 * ```ts
 * const anr = findAnrDialog(snapshot);
 * if (anr?.wait) await client.tap(centerOf(anr.wait).x, centerOf(anr.wait).y);
 * ```
 */
export function findAnrDialog(snapshot: Snapshot): AnrDialog | undefined {
  for (const w of snapshot.root.children) {
    if (w.raw?.['package'] !== 'android') continue;
    let title = w.name !== null && ANR_TITLE.test(w.name) ? w.name : undefined;
    let wait: UiNode | undefined;
    for (const node of walk(w)) {
      if (title === undefined && node.text !== null && ANR_TITLE.test(node.text)) title = node.text;
      if (wait === undefined && node.visible && /^wait$/i.test(node.text ?? node.name ?? ''))
        wait = node;
    }
    if (title !== undefined) return { title, wait };
  }
  return undefined;
}

/**
 * The window that has input focus, from `dumpsys window` output (`mCurrentFocus=Window{...}`), or
 * `undefined` when none has it. ANR dialogs show up as `Application Not Responding: <pkg>`.
 *
 * @example
 * ```ts
 * currentFocus('  mCurrentFocus=Window{1a2b u0 com.android.settings/.Settings}');
 * // 'com.android.settings/.Settings'
 * ```
 */
export function currentFocus(dumpsysWindow: string): string | undefined {
  const m = /mCurrentFocus=Window\{\S+ u\d+ ([^}]+)\}/.exec(dumpsysWindow);
  return m?.[1]?.trim();
}

/**
 * The package an ANR dialog is about. Reads the focused window first (`Application Not
 * Responding: <pkg>` while the dialog has focus), then the last `ANR in <pkg>` line of
 * ActivityManager's logcat. `undefined` when neither names one.
 *
 * @example
 * ```ts
 * anrPackage('  mCurrentFocus=Window{9f0 u0 Application Not Responding: com.android.settings}', '');
 * // 'com.android.settings'
 * ```
 */
export function anrPackage(dumpsysWindow: string, logcat: string): string | undefined {
  const focus = currentFocus(dumpsysWindow);
  const m = focus !== undefined ? /^Application Not Responding: (\S+)/.exec(focus) : null;
  if (m?.[1]) return m[1];
  let last: string | undefined;
  for (const l of logcat.split(/\r?\n/)) {
    const a = /ANR in (\S+)/.exec(l);
    if (a?.[1]) last = a[1];
  }
  return last;
}

/**
 * Whether an ANR in `pkg` may be dismissed with "Wait" and the run go on. Only ANRs of other
 * packages (the launcher, system UI) may: an ANR in the app under test or in the agent is exactly
 * what the procedure must catch, and so is one whose package cannot be identified.
 *
 * @example
 * ```ts
 * mayDismissAnr('com.google.android.apps.nexuslauncher'); // true
 * mayDismissAnr('com.android.settings'); // false
 * ```
 */
export function mayDismissAnr(pkg: string | undefined): boolean {
  if (pkg === undefined) return false;
  const base = pkg.split(':')[0];
  return base !== SETTINGS_PACKAGE && base !== AGENT_PACKAGE;
}

/** PRD "UI speed": median native find + tap below 300 ms on an emulator. */
export const FIND_TAP_TARGET_MEDIAN_MS = 300;

/** A speed target and whether a measured value met it. */
export interface TargetResult {
  name: string;
  /** Measured value (ms). */
  value: number;
  /** The value must be below this (ms). */
  limit: number;
  met: boolean;
  /** When true a missed target fails the run; otherwise it is reported as a warning only. */
  enforced: boolean;
}

/**
 * Compares a measured value with a "below `limit`" target. A value that is not a finite number
 * (no measurement) never meets it.
 *
 * @example
 * ```ts
 * checkTarget('find + tap median', 355.7, 300, false);
 * // { name: 'find + tap median', value: 355.7, limit: 300, met: false, enforced: false }
 * ```
 */
export function checkTarget(
  name: string,
  value: number,
  limit: number,
  enforced: boolean,
): TargetResult {
  return { name, value, limit, met: Number.isFinite(value) && value < limit, enforced };
}

const fmt = (n: number): string => (Number.isFinite(n) ? String(Math.round(n * 10) / 10) : '-');

/**
 * Markdown summary of a report: device, one row per step, and the latency medians and p95s.
 *
 * @example
 * ```ts
 * appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummary(report));
 * ```
 */
export function formatSummary(report: DeviceCheckReport): string {
  const d = report.device ?? {};
  const lines = [
    `## Android device procedure: ${report.ok ? 'PASS' : 'FAIL'}`,
    '',
    `Device: API ${String(d['apiLevel'] ?? '?')}, Android ${String(d['osVersion'] ?? '?')}, ` +
      `${String(d['model'] ?? '?')}, emulator ${String(d['emulator'] ?? '?')}`,
    '',
    '| Step | Result | ms | Detail |',
    '| --- | --- | --- | --- |',
    ...report.steps.map(
      (s) =>
        `| ${s.name} | ${s.ok ? 'pass' : '**FAIL**'} | ${fmt(s.ms)} | ${s.detail.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`,
    ),
  ];
  const rows: string[] = [];
  const add = (label: string, s: Summary | undefined): void => {
    if (s && s.n > 0)
      rows.push(
        `| ${label} | ${s.n} | ${fmt(s.median)} | ${fmt(s.p95)} | ${fmt(s.min)} | ${fmt(s.max)} |`,
      );
  };
  const m = report.measurements as Record<
    string,
    Record<string, CallSeries & { nodeCount?: Summary; totalMs?: Summary }>
  >;
  for (const [variant, s] of Object.entries(m['treeGet'] ?? {})) {
    add(`tree.get ${variant}: agent ms`, s.agentMs);
    add(`tree.get ${variant}: round trip ms`, s.roundTripMs);
    add(`tree.get ${variant}: nodes`, s.nodeCount);
    add(`tree.get ${variant}: wire bytes (gzip)`, s.wireBytes);
  }
  const tap = m['tap'] as unknown as CallSeries | undefined;
  add('action.tap: agent ms', tap?.agentMs);
  add('action.tap: round trip ms', tap?.roundTripMs);
  const findTap = m['findTap'] as unknown as { totalMs?: Summary } | undefined;
  add('find + tap: total ms (target median < 300)', findTap?.totalMs);
  const nodeTap = m['nodeTap'] as unknown as CallSeries | undefined;
  add('action.tap node target + checks: agent ms', nodeTap?.agentMs);
  add('action.tap node target + checks: round trip ms', nodeTap?.roundTripMs);
  const findNodeTap = m['findNodeTap'] as unknown as { totalMs?: Summary } | undefined;
  add('find + node-target tap: total ms (target median < 300)', findNodeTap?.totalMs);
  if (typeof report.measurements['startupMs'] === 'number')
    rows.push(`| agent start-up ms | 1 | ${fmt(report.measurements['startupMs'])} | - | - | - |`);
  if (rows.length > 0) {
    lines.push(
      '',
      '| Measurement | n | median | p95 | min | max |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows,
    );
  }
  if (report.systemDialogs && report.systemDialogs.length > 0) {
    lines.push(
      '',
      `System ANR dialogs dismissed (from the emulator, not the agent): ${report.systemDialogs.length}`,
      '',
      ...report.systemDialogs.map((d) => `- ${d.replace(/\n/g, ' ')}`),
    );
  }
  if (report.targets && report.targets.length > 0) {
    lines.push(
      '',
      '| Target | Measured | Limit | Result |',
      '| --- | --- | --- | --- |',
      ...report.targets.map(
        (t) =>
          `| ${t.name} | ${fmt(t.value)} | < ${fmt(t.limit)} | ${
            t.met ? 'met' : `**MISSED** (${t.enforced ? 'fails the run' : 'warning only'})`
          } |`,
      ),
    );
  }
  return lines.join('\n') + '\n';
}

/** Sends one raw request to the agent's forwarded port and resolves with the HTTP status. */
function rawStatus(hostPort: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: hostPort,
        method: 'GET',
        path: '/v1/health',
        headers,
        agent: false,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.setTimeout(10_000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Called with every snapshot a wait helper takes; resolves true when it handled something on
 * screen (a system dialog) so the snapshot must not be judged.
 */
type SnapshotGuard = (s: Snapshot) => Promise<boolean>;

/** Takes snapshots until `predicate` holds or `timeoutMs` passes; returns the last snapshot. */
async function waitForTree(
  agent: RunningAgent,
  predicate: (s: Snapshot) => boolean,
  timeoutMs: number,
  guard?: SnapshotGuard,
): Promise<{ ok: boolean; snapshot: Snapshot }> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const snapshot = await agent.client.treeGet({ settle: { maxWaitMs: 200, quietMs: 50 } });
    if (guard && (await guard(snapshot))) continue;
    if (predicate(snapshot)) return { ok: true, snapshot };
    if (Date.now() > end) return { ok: false, snapshot };
    await sleep(100);
  }
}

/**
 * Layout signature of a snapshot: every visible, on-screen node's role, text and bounds. Two
 * snapshots with the same signature show the same layout.
 *
 * @example
 * ```ts
 * if (layoutSignature(a) === layoutSignature(b)) console.log('nothing moved');
 * ```
 */
export function layoutSignature(snapshot: Snapshot): string {
  const parts: string[] = [];
  for (const node of walk(snapshot.root)) {
    if (!node.visible || !node.onScreen) continue;
    const b = node.bounds;
    parts.push(`${node.role}|${node.text ?? ''}|${b.x},${b.y},${b.width},${b.height}`);
  }
  return parts.join('\n');
}

/**
 * Takes snapshots until `predicate` holds and the layout ({@link layoutSignature}) has not changed
 * for `quietMs`, or `timeoutMs` passes.
 */
async function waitForStableLayout(
  agent: RunningAgent,
  predicate: (s: Snapshot) => boolean,
  quietMs: number,
  timeoutMs: number,
  guard?: SnapshotGuard,
): Promise<{ ok: boolean; snapshot: Snapshot }> {
  const end = Date.now() + timeoutMs;
  let since = Date.now();
  let last = '';
  for (;;) {
    const snapshot = await agent.client.treeGet();
    if (guard && (await guard(snapshot))) {
      last = '';
      since = Date.now();
      continue;
    }
    const sig = predicate(snapshot) ? layoutSignature(snapshot) : '';
    if (sig === '' || sig !== last) {
      last = sig;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) {
      return { ok: true, snapshot };
    }
    if (Date.now() > end) return { ok: false, snapshot };
    await sleep(250);
  }
}

class StepFailed extends Error {}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      serial: { type: 'string' },
      'agent-apk': { type: 'string' },
      iterations: { type: 'string', default: '30' },
      out: { type: 'string' },
      summary: { type: 'string' },
      'fail-on-target': { type: 'boolean', default: false },
    },
  });
  const failOnTarget = values['fail-on-target'] === true;
  const n = Number(values.iterations);
  if (!Number.isInteger(n) || n < 1) throw new Error('--iterations must be a positive integer');
  const apk = values['agent-apk'];
  if (apk === undefined) throw new Error('--agent-apk is required');
  const adb = new Adb(values.serial !== undefined ? { serial: values.serial } : {});
  const log = (line: string): void => console.error(`[device-check] ${line}`);

  // The launcher generates the token; keep it to check that it never reaches logcat.
  const secrets: string[] = [];
  const launcherAdb: LauncherAdb = {
    serial: adb.serial,
    addSecret: (s) => {
      secrets.push(s);
      adb.addSecret(s);
    },
    argsFor: (a) => adb.argsFor(a),
    install: (p) => adb.install(p),
    uninstall: (p) => adb.uninstall(p),
    forceStop: (p) => adb.forceStop(p),
    spawn: (a) => adb.spawn(a),
    forward: (p) => adb.forward(p),
    removeForward: (p) => adb.removeForward(p),
  };

  const report: DeviceCheckReport = {
    date: new Date().toISOString(),
    steps: [],
    measurements: {},
    ok: true,
  };
  const step = async (
    name: string,
    fn: () => Promise<string>,
    opts: { fatal?: boolean } = {},
  ): Promise<boolean> => {
    const t0 = performance.now();
    let ok = true;
    let detail: string;
    try {
      detail = await fn();
    } catch (e) {
      ok = false;
      detail = e instanceof Error ? e.message : String(e);
    }
    const ms = performance.now() - t0;
    report.steps.push({ name, ok, ms, detail });
    log(`${ok ? 'PASS' : 'FAIL'} ${name} (${Math.round(ms)} ms): ${detail}`);
    if (!ok) {
      report.ok = false;
      if (opts.fatal) throw new StepFailed(name);
    }
    return ok;
  };
  // One device shell line; `adb shell` joins its arguments anyway.
  const shell = (cmd: string): Promise<string> => adb.shell([cmd]);
  const settingsPid = async (): Promise<string> =>
    (await shell(`pidof ${SETTINGS_PACKAGE} || true`)).trim();

  const tokenNotInLogcat = async (): Promise<string> => {
    const token = secrets[0];
    if (!token) throw new Error('the launcher registered no token');
    // Streamed: with a 16 MB buffer per log, `logcat -d` can print more than adb.run buffers.
    const scan = await scanCommand(adb.adbPath, adb.argsFor(['logcat', '-d']), token, 60_000);
    if (scan.found) throw new Error('the agent token appears in logcat');
    return `${scan.lines} logcat lines checked`;
  };

  const ctx: { agent?: RunningAgent } = {};
  try {
    await step(
      'device',
      async () => {
        const sdk = (await adb.shell(['getprop', 'ro.build.version.sdk'])).trim();
        const release = (await adb.shell(['getprop', 'ro.build.version.release'])).trim();
        // The emulator runner returns once sys.boot_completed is 1, but the launcher and system
        // apps are still starting then (an API 34 run saw "Pixel Launcher isn't responding" a
        // minute later). Wait for boot, then for the home screen to hold input focus steadily.
        const bootEnd = Date.now() + 120_000;
        while (
          (await adb.shell(['getprop', 'sys.boot_completed'])).trim() !== '1' ||
          (await adb.shell(['getprop', 'init.svc.bootanim'])).trim() === 'running'
        ) {
          if (Date.now() > bootEnd) throw new Error('boot did not complete within 120 s');
          await sleep(1000);
        }
        await adb.shell([
          'am',
          'start',
          '-W',
          '-a',
          'android.intent.action.MAIN',
          '-c',
          'android.intent.category.HOME',
        ]);
        const focusEnd = Date.now() + 60_000;
        let focus: string | undefined;
        let same = 0;
        for (;;) {
          const now = currentFocus(await adb.shell(['dumpsys', 'window']));
          same = now !== undefined && now === focus ? same + 1 : 0;
          focus = now;
          if (same >= 3) break;
          if (Date.now() > focusEnd) break;
          await sleep(1000);
        }
        const focusNote =
          same >= 3
            ? `focus steady on ${focus ?? '?'}`
            : `focus not steady within 60 s (last: ${focus ?? 'none'})`;
        if (focus?.includes('Application Not Responding'))
          log(`system ANR dialog before the agent started: ${focus}; handled once the agent runs`);
        // A larger log buffer, so the token check at the end still sees the launch lines. Best
        // effort: some images refuse to resize.
        const resized = await adb.run(['logcat', '-G', '16M']).then(
          () => 'logcat buffer 16M',
          () => 'logcat buffer not resized',
        );
        return `API ${sdk}, Android ${release}, boot complete, ${focusNote}, ${resized}`;
      },
      { fatal: true },
    );
    await step(
      'install agent APK',
      async () => {
        await adb.uninstall(LEGACY_TEST_PACKAGE).catch(() => undefined);
        await adb.install(apk);
        return `adb install -r -t ${apk}`;
      },
      { fatal: true },
    );
    await step('instrumentation listed', async () => {
      const out = await adb.shell(['pm', 'list', 'instrumentation']);
      const line = out.split(/\r?\n/).find((l) => l.includes(AGENT_PACKAGE));
      const want = `instrumentation:${AGENT_PACKAGE}/.PrismInstrumentation (target=${AGENT_PACKAGE})`;
      if (line?.trim() !== want)
        throw new Error(`expected "${want}", got ${JSON.stringify(line ?? out.trim())}`);
      return line.trim();
    });
    await step('start without token fails cleanly', async () => {
      // `; true`: newer adb passes the exit status through, and only the output matters here.
      const out = await shell(`am instrument -w -r ${AGENT_INSTRUMENTATION}; true`);
      const problems = checkNoTokenOutput(out);
      if (problems.length > 0) throw new Error(`${problems.join('; ')}. Output: ${out.trim()}`);
      return out.trim().split(/\r?\n/).join(' / ');
    });
    let pidBefore = '';
    await step(
      'open Settings',
      async () => {
        await adb.shell(['input', 'keyevent', 'KEYCODE_WAKEUP']);
        await adb.shell(['wm', 'dismiss-keyguard']).catch(() => '');
        await adb.shell(['am', 'start', '-W', '-a', 'android.settings.SETTINGS']);
        pidBefore = await settingsPid();
        if (!pidBefore) throw new Error(`${SETTINGS_PACKAGE} is not running`);
        return `pid ${pidBefore}`;
      },
      { fatal: true },
    );
    await step(
      'start agent (am instrument, ready line, adb forward, hello)',
      async () => {
        const agent = await launchAgent({ adb: launcherAdb, log });
        ctx.agent = agent;
        const h = agent.hello;
        report.device = { ...h.device };
        report.measurements['startupMs'] = Math.round(agent.startupMs);
        return (
          `instance ${agent.ready.instanceId}, device port ${agent.ready.port}, host port ${agent.hostPort}, ` +
          `protocol ${h.protocol.selected}, startup ${Math.round(agent.startupMs)} ms`
        );
      },
      { fatal: true },
    );
    const running = ctx.agent;
    if (!running) throw new StepFailed('no agent');
    // System ANR dialogs for other packages ("Pixel Launcher isn't responding") come from the
    // emulator, not from the app under test or the agent. Tap "Wait", log why the system raised it,
    // and go on; at most MAX_ANR_DISMISSALS per run, then the run fails. An ANR in Settings or the
    // agent (or one whose package can't be identified) fails the run at once (see mayDismissAnr).
    const systemDialogs: string[] = [];
    report.systemDialogs = systemDialogs;
    const anrGuard: SnapshotGuard = async (snap) => {
      const anr = findAnrDialog(snap);
      if (!anr) return false;
      if (systemDialogs.length >= MAX_ANR_DISMISSALS)
        throw new Error(
          `system ANR dialog "${anr.title}" appeared again after ${systemDialogs.length} dismissals`,
        );
      const out = await shell('logcat -d -s ActivityManager:E; true');
      const pkg = anrPackage(await shell('dumpsys window windows; true'), out);
      if (!mayDismissAnr(pkg))
        throw new Error(
          `ANR dialog "${anr.title}" is for ${pkg ?? 'an unidentified package'}; ` +
            `an ANR in ${SETTINGS_PACKAGE} or ${AGENT_PACKAGE} is never dismissed`,
        );
      if (!anr.wait) throw new Error(`system ANR dialog "${anr.title}" has no "Wait" button`);
      const lines = out.split(/\r?\n/);
      const at = lines.map((l) => /ANR in /.test(l)).lastIndexOf(true);
      const reason =
        at >= 0
          ? lines
              .slice(at, at + 4)
              .map((l) => l.replace(/^.*ActivityManager: /, '').trim())
              .join(' | ')
          : 'no "ANR in" line in logcat';
      const c = centerOf(anr.wait);
      await running.client.tap(c.x, c.y);
      const note = `"${anr.title}" dismissed with Wait; ${reason}`;
      systemDialogs.push(note);
      log(`system ANR dialog: ${note}`);
      await sleep(500);
      return true;
    };
    // Checked right after the start too: the launch lines (ActivityManager's line for
    // `am instrument`, the agent's own start-up log) are where a leak is most likely, and the end
    // of the run may have pushed them out of the ring buffer.
    await step('token never in logcat (after start)', () => tokenNotInLogcat());
    await step('hello fields', async () => {
      const h = running.hello;
      const sdk = Number((await adb.shell(['getprop', 'ro.build.version.sdk'])).trim());
      const problems: string[] = [];
      if (h.device.apiLevel !== sdk)
        problems.push(`apiLevel ${String(h.device.apiLevel)} != ${sdk}`);
      if (h.device.emulator !== true) problems.push(`emulator is ${String(h.device.emulator)}`);
      if (h.device.platform !== 'android') problems.push(`platform ${h.device.platform}`);
      if (h.protocol.selected !== '1.0') problems.push(`protocol ${h.protocol.selected}`);
      if (problems.length > 0) throw new Error(problems.join('; '));
      return `apiLevel ${sdk}, emulator true, model ${h.device.model}, capabilities ${h.capabilities.join(' ')}`;
    });
    await step('app under test kept running', async () => {
      const pidAfter = await settingsPid();
      if (pidAfter !== pidBefore)
        throw new Error(`Settings pid ${pidBefore} before, ${pidAfter || 'none'} after`);
      return `pid ${pidAfter} unchanged`;
    });
    await step('session.start', async () => `session ${await running.client.sessionStart()}`, {
      fatal: true,
    });
    await step('tree.get', async () => {
      let snap = await running.client.treeGet({ settle: { maxWaitMs: 1000, quietMs: 100 } });
      let note = '';
      if (await anrGuard(snap)) {
        // The dialog may have pushed Settings back; bring it to the front, then check as usual.
        await adb.shell(['am', 'start', '-W', '-a', 'android.settings.SETTINGS']);
        await waitForTree(
          running,
          (s) => findByText(s.root, HOME_ENTRY) !== undefined,
          10_000,
          anrGuard,
        );
        snap = await running.client.treeGet({ settle: { maxWaitMs: 1000, quietMs: 100 } });
        note = ` (after dismissing a system ANR dialog: ${systemDialogs[systemDialogs.length - 1] ?? ''})`;
      }
      const { problems, summary } = checkTreeShape(snap, SETTINGS_PACKAGE);
      if (!findByText(snap.root, HOME_ENTRY))
        problems.push(`no node with text ${String(HOME_ENTRY)}`);
      if (problems.length > 0) throw new Error(`${problems.join('; ')} (${summary})${note}`);
      return summary + note;
    });
    await step(
      'security: 401 without token, 403 for Origin and foreign Host, loopback only',
      async () => {
        const token = secrets[0] ?? '';
        const auth = { Authorization: `Bearer ${token}` };
        const results = {
          noToken: await rawStatus(running.hostPort, {}),
          withOrigin: await rawStatus(running.hostPort, { ...auth, Origin: 'http://x' }),
          foreignHost: await rawStatus(running.hostPort, { ...auth, Host: 'evil.com' }),
          valid: await rawStatus(running.hostPort, { ...auth }),
        };
        const tcp = await shell('cat /proc/net/tcp /proc/net/tcp6 2>/dev/null; true');
        const listening = listeningAddresses(tcp, running.ready.port);
        const problems: string[] = [];
        if (results.noToken !== 401) problems.push(`no token: ${results.noToken}`);
        if (results.withOrigin !== 403) problems.push(`Origin: ${results.withOrigin}`);
        if (results.foreignHost !== 403) problems.push(`Host evil.com: ${results.foreignHost}`);
        if (results.valid !== 200) problems.push(`valid request: ${results.valid}`);
        if (listening.length === 0 || listening.some((a) => a !== '127.0.0.1'))
          problems.push(`listening on ${listening.join(', ') || 'nothing'}`);
        const detail = `401/403/403/200 as expected; listening on ${listening.join(', ')}`;
        if (problems.length > 0) throw new Error(problems.join('; '));
        return detail;
      },
    );
    // Brings the Settings home to the front (not timed). CLEAR_TASK restarts the Settings task,
    // so whatever page or app the previous tap opened, the next one starts from the same screen.
    const resetHome = async (): Promise<Snapshot> => {
      await adb.shell([
        'am',
        'start',
        '-W',
        '-a',
        'android.settings.SETTINGS',
        '-f',
        String(0x10008000),
      ]);
      const home = await waitForTree(running, onHome, 10_000, anrGuard);
      if (!home.ok)
        throw new Error(
          `Settings home did not come up; on screen: ${describeScreen(home.snapshot)}`,
        );
      // The API 29 Settings home loads its suggestion cards after it is drawn, which moves the
      // list down after a settled snapshot (seen in CI: a tap computed from the earlier layout
      // opened Gmail's "Set up email" or Display). The measurement is find + tap on a static
      // element, so wait (not timed) until the layout has stopped changing.
      const stable = await waitForStableLayout(running, onHome, 1000, 10_000, anrGuard);
      if (!stable.ok)
        throw new Error(
          `Settings home layout did not stop changing within 10 s; on screen: ${describeScreen(stable.snapshot)}`,
        );
      return stable.snapshot;
    };
    // The last activity starts, for failure messages: which app or page a tap opened.
    const recentStarts = async (): Promise<string> => {
      const out = await shell('logcat -d -s ActivityTaskManager:I ActivityManager:I; true');
      const starts = out.split(/\r?\n/).filter((l) => l.includes('START u0'));
      return starts
        .slice(-3)
        .map((l) => l.replace(/^.*START u0 /, 'START '))
        .join(' / ');
    };
    // Taps HOME_ENTRY on `snap` and waits for the page it opens. Resolves with the tap result and
    // whether the page opened; on failure also with what is on screen and the last activity starts.
    // With `node`, taps by node target with every check (NODE_TAP_CHECKS; stableMs 0 after a
    // settled snapshot, protocol.md §9.3) instead of at the node's centre.
    const tapHomeEntry = async (
      snap: Snapshot,
      node = false,
    ): Promise<{
      res: ActionResult;
      tappedAt: number;
      stats?: CallStats;
      opened: boolean;
      why: string;
      foreign: boolean;
    }> => {
      const entry = findByText(snap.root, HOME_ENTRY);
      if (!entry || !onHome(snap))
        throw new Error(`not on the Settings home; on screen: ${describeScreen(snap)}`);
      const c = centerOf(entry);
      const res = node
        ? await running.client.tapNode(
            { snapshotId: snap.snapshotId, nodeId: entry.id },
            { checks: nodeTapChecks(snap) },
          )
        : await running.client.tap(c.x, c.y);
      const tappedAt = performance.now();
      const stats = running.client.lastStats;
      const page = await waitForTree(
        running,
        (s) => findByText(s.root, DETAIL_ENTRY) !== undefined,
        5000,
        anrGuard,
      );
      if (page.ok)
        return {
          res,
          tappedAt,
          ...(stats ? { stats } : {}),
          opened: true,
          why: '',
          foreign: false,
        };
      // An application window of another app: something other than the tapped row took the screen.
      const foreign = page.snapshot.root.children.some(
        (w) => w.raw?.['windowType'] === 'application' && w.raw['package'] !== SETTINGS_PACKAGE,
      );
      const why =
        `tapped ${fmt(c.x)},${fmt(c.y)} but ${String(DETAIL_ENTRY)} did not appear; on screen: ` +
        `${describeScreen(page.snapshot)}; recent activity starts: ${await recentStarts()}`;
      return { res, tappedAt, ...(stats ? { stats } : {}), opened: false, why, foreign };
    };

    await step('tap opens a Settings page', async () => {
      const snap = await resetHome();
      const t = await tapHomeEntry(snap);
      if (!t.opened) throw new Error(t.why);
      return `tapped "Network & internet" at ${fmt(t.res.at.x)},${fmt(t.res.at.y)} (agent ${fmt(t.res.durationMs)} ms); the page opened`;
    });

    // P1-27: a node target with every check taps the row, and the same reference gets
    // `stale-node` once the screen has changed (protocol.md §7.2, §9.2).
    await step(
      'node target: tap with checks, then stale-node after the screen changes',
      async () => {
        // Enough retained snapshots that the reference survives the polling below; restored after.
        await running.client.sessionStart(true, { snapshotRetain: 64 });
        try {
          const snap = await resetHome();
          const node = findByText(snap.root, HOME_ENTRY);
          if (!node) throw new Error(`no node with text ${String(HOME_ENTRY)}`);
          const ref = { snapshotId: snap.snapshotId, nodeId: node.id };
          const res = await running.client.tapNode(ref, { checks: NODE_TAP_CHECKS });
          const agentMs = running.client.lastStats?.timing?.durationMs ?? NaN;
          const page = await waitForTree(
            running,
            (s) => findByText(s.root, DETAIL_ENTRY) !== undefined,
            5000,
          );
          if (!page.ok)
            throw new Error(
              `node tap at ${fmt(res.at.x)},${fmt(res.at.y)} did not open the page; on screen: ${describeScreen(page.snapshot)}`,
            );
          const acted = res.actedOn
            ? `checks ran on ${res.actedOn.role} ${res.actedOn.nodeId}`
            : 'no retargeting';
          // The page that opened replaced the home: the old reference must now be stale.
          const stale = await running.client
            .tapNode(ref, { checks: NODE_TAP_CHECKS })
            .then(() => undefined)
            .catch((e: unknown) => e);
          if (!(stale instanceof AgentError) || stale.code !== 'stale-node')
            throw new Error(
              `tapping ${node.id} of ${snap.snapshotId} after the screen changed: expected stale-node, got ${stale instanceof Error ? stale.message : 'a tap'}`,
            );
          // A new session drops the cache: the same reference is now a stale snapshot.
          await running.client.sessionStart(true);
          const evicted = await running.client
            .tapNode(ref)
            .then(() => undefined)
            .catch((e: unknown) => e);
          if (!(evicted instanceof AgentError) || evicted.code !== 'stale-snapshot')
            throw new Error(
              `after a new session: expected stale-snapshot, got ${evicted instanceof Error ? evicted.message : 'a tap'}`,
            );
          report.measurements['nodeTapAgentMs'] = agentMs;
          return (
            `tapped ${node.id} with all checks (${acted}, agent ${fmt(agentMs)} ms), the page opened; ` +
            `then stale-node: ${stale.message}; then stale-snapshot after a new session`
          );
        } finally {
          await running.client.sessionStart(true).catch(() => undefined);
        }
      },
    );

    await step(`latency: tree.get variants (${n} iterations each)`, async () => {
      // Measured on the Settings home (the tap step above left the "Network & internet" page open).
      await resetHome();
      const variants: Record<string, Record<string, unknown>> = {
        default: {},
        noRaw: { include: { raw: false } },
        settle50: { settle: { maxWaitMs: 200, quietMs: 50 } },
      };
      // Interleaved (default, noRaw, settle50, default, ...) so that background activity on the
      // emulator falls on all variants alike instead of on whichever series runs first.
      const stats: Record<string, CallStats[]> = {};
      const counts: Record<string, number[]> = {};
      for (const [name, params] of Object.entries(variants)) {
        await running.client.treeGet(params); // warm-up, not counted
        stats[name] = [];
        counts[name] = [];
      }
      for (let i = 0; i < n; i++) {
        for (const [name, params] of Object.entries(variants)) {
          const snap = await running.client.treeGet(params);
          if (running.client.lastStats) stats[name]?.push(running.client.lastStats);
          counts[name]?.push(snap.nodeCount);
        }
      }
      const treeGet: Record<string, unknown> = {};
      for (const name of Object.keys(variants)) {
        treeGet[name] = {
          ...callSeries(stats[name] ?? []),
          nodeCount: summarize(counts[name] ?? []),
        };
      }
      report.measurements['treeGet'] = treeGet;
      const d = treeGet['default'] as CallSeries;
      return `default: agent median ${fmt(d.agentMs.median)} ms, round trip median ${fmt(d.roundTripMs.median)} ms`;
    });
    // Shared by both find + tap series: iterations interrupted by another app's window (see
    // tapHomeEntry) are reported and run again, at most MAX_INTERRUPTIONS times per series. A tap
    // that opens nothing, or the wrong Settings page, fails the step.
    const findTapSeries = async (
      node: boolean,
    ): Promise<{
      totals: number[];
      taps: CallStats[];
      interruptions: string[];
      settled: number;
    }> => {
      const totals: number[] = [];
      const taps: CallStats[] = [];
      const interruptions: string[] = [];
      let settled = 0;
      for (let i = 0; totals.length < n; i++) {
        await resetHome();
        // Timed like the spike's --find-tap: tree.get with settle, host-side match, tap.
        const t0 = performance.now();
        const snap = await running.client.treeGet({ settle: { maxWaitMs: 200, quietMs: 50 } });
        const t = await tapHomeEntry(snap, node);
        if (t.opened) {
          totals.push(t.tappedAt - t0);
          if (t.stats) taps.push(t.stats);
          if (snap.idle?.settled === true) settled++;
          continue;
        }
        if (!t.foreign || interruptions.length >= MAX_INTERRUPTIONS)
          throw new Error(`iteration ${i}: ${t.why}`);
        interruptions.push(`iteration ${i}: ${t.why}`);
        log(`interrupted, running again: ${t.why}`);
      }
      return { totals, taps, interruptions, settled };
    };
    // P1-27: the node-target tap with every check, as a series (auto-wait runs on this path, and
    // protocol §9.4 budgets about 120 ms for the action), reported against the PRD target too.
    await step(`latency: find + node-target tap with all checks (${n} iterations)`, async () => {
      const { totals, taps, interruptions, settled } = await findTapSeries(true);
      const totalMs = summarize(totals);
      const tap = callSeries(taps);
      report.measurements['findNodeTap'] = {
        totalMs,
        targetMedianMs: FIND_TAP_TARGET_MEDIAN_MS,
        settledSnapshots: settled,
        interruptions,
      };
      report.measurements['nodeTap'] = tap;
      return (
        `find + node tap median ${fmt(totalMs.median)} ms, p95 ${fmt(totalMs.p95)} ms; ` +
        `action.tap with checks: agent median ${fmt(tap.agentMs.median)} ms, p95 ${fmt(tap.agentMs.p95)} ms; ` +
        `${settled}/${totals.length} snapshots settled (stableMs 0)` +
        (interruptions.length > 0
          ? `; ${interruptions.length} interrupted iteration(s) run again: ${interruptions.join(' | ')}`
          : '')
      );
    });
    await step(`latency: find + tap (${n} iterations)`, async () => {
      const { totals, taps, interruptions } = await findTapSeries(false);
      const totalMs = summarize(totals);
      report.measurements['findTap'] = {
        totalMs,
        targetMedianMs: FIND_TAP_TARGET_MEDIAN_MS,
        interruptions,
      };
      report.measurements['tap'] = callSeries(taps);
      return (
        `find + tap median ${fmt(totalMs.median)} ms, p95 ${fmt(totalMs.p95)} ms; every counted tap opened the page` +
        (interruptions.length > 0
          ? `; ${interruptions.length} interrupted iteration(s) run again: ${interruptions.join(' | ')}`
          : '')
      );
    });
    // The PRD speed target, reported on its own (not as part of the latency step, which only
    // checks that every tap landed). Shared CI emulators have no GPU and noisy neighbours, so by
    // default a miss is a warning; --fail-on-target makes it fail the run.
    const findTap = report.measurements['findTap'] as { totalMs?: Summary } | undefined;
    const target = checkTarget(
      'find + tap median (PRD: < 300 ms on an emulator)',
      findTap?.totalMs?.median ?? NaN,
      FIND_TAP_TARGET_MEDIAN_MS,
      failOnTarget,
    );
    const findNodeTap = report.measurements['findNodeTap'] as { totalMs?: Summary } | undefined;
    const nodeTarget = checkTarget(
      'find + node-target tap with all checks, median (PRD: < 300 ms on an emulator)',
      findNodeTap?.totalMs?.median ?? NaN,
      FIND_TAP_TARGET_MEDIAN_MS,
      failOnTarget,
    );
    report.targets = [target, nodeTarget];
    if (!nodeTarget.met) {
      const msg = `PRD target MISSED: find + node-target tap median ${fmt(nodeTarget.value)} ms, target < ${nodeTarget.limit} ms`;
      log(msg);
      if (process.env['GITHUB_ACTIONS'] === 'true') console.log(`::warning::${msg}`);
      if (failOnTarget) report.ok = false;
    }
    if (!target.met) {
      const msg = `PRD target MISSED: find + tap median ${fmt(target.value)} ms, target < ${target.limit} ms`;
      log(msg);
      if (process.env['GITHUB_ACTIONS'] === 'true') console.log(`::warning::${msg}`);
      if (failOnTarget) report.ok = false;
    } else {
      log(`PRD target met: find + tap median ${fmt(target.value)} ms < ${target.limit} ms`);
    }
    await step('token never in logcat (end of run)', () => tokenNotInLogcat());
    await step('stop agent', async () => {
      await running.stop();
      delete ctx.agent;
      // force-stop returns before the process is gone; poll for up to 5 s.
      const end = Date.now() + 5000;
      let pid = '';
      for (;;) {
        pid = (await shell(`pidof ${AGENT_PACKAGE} || true`)).trim();
        if (!pid || Date.now() > end) break;
        await sleep(200);
      }
      if (pid) throw new Error(`agent process ${pid} still running 5 s after force-stop`);
      return 'session stopped, forward removed, agent process gone';
    });
  } catch (e) {
    if (!(e instanceof StepFailed)) {
      report.ok = false;
      report.steps.push({
        name: 'unexpected error',
        ok: false,
        ms: 0,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  } finally {
    await ctx.agent?.stop().catch(() => undefined);
  }

  const json = JSON.stringify({ ...report, devicePort: DEFAULT_DEVICE_PORT }, null, 2);
  if (values.out) writeFileSync(values.out, json);
  const summary = formatSummary(report);
  if (values.summary) appendFileSync(values.summary, summary);
  console.log(json);
  console.log(summary);
  if (!report.ok) process.exitCode = 1;
}

// Run only when executed directly, not when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
