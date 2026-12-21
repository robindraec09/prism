/**
 * Integration tests against a real Chromium-family browser (WEB-1). They use the browser that
 * `findChromium()` finds ($PRISM_CHROMIUM_PATH, else a standard install location). Without a
 * browser they are skipped with a message, except in CI (`CI` set) or with
 * `PRISM_REQUIRE_BROWSER=1`, where a missing browser fails the run.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  isPrismError,
  type DriverSession,
  type NodeRef,
  type PrismError,
  type UiNode,
} from '@prismtest/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CdpConnection } from './cdp/connection.js';
import { chromium, SHUTDOWN_WARNING_CODE } from './driver.js';
import { imageSize } from './image.js';
import {
  findChromium,
  launchBrowserProcess,
  listWindowsProcesses,
  runWindowsProcessScript,
  windowsBrowserTreeRows,
} from './launcher.js';
import type { ChromiumSession } from './session.js';

/**
 * Windows only: what still names a closed browser's profile, from a fresh process listing, as
 * one log line; ends what it finds, each only if its creation time still matches the listing.
 * Evidence for P0-27e: whether a clean Chrome exit leaves processes behind, which close() does
 * not list for.
 */
async function windowsLeftovers(label: string, userDataDir: string): Promise<number[]> {
  const listing = await listWindowsProcesses({ timeoutMs: 30_000 });
  if (listing.processes === undefined) {
    console.log(`[chromium.integration] ${label}: could not list processes: ${listing.failure}`);
    return [];
  }
  const treeRows = windowsBrowserTreeRows(listing.processes, userDataDir);
  const tree = treeRows.map((row) => row.pid);
  const rows = treeRows.map(
    (row) => `${String(row.pid)} ${(row.commandLine ?? '?').slice(0, 160)}`,
  );
  console.log(
    `[chromium.integration] ${label}: ${String(tree.length)} processes still named the profile (listed in ${String(listing.elapsedMs)} ms)${rows.length === 0 ? '' : `: ${rows.join(' | ')}`}`,
  );
  if (treeRows.length > 0) {
    await runWindowsProcessScript({
      targets: treeRows,
      waitMs: 2_000,
      list: false,
      timeoutMs: 30_000,
    });
  }
  return tree;
}

/**
 * Whether a promise has settled, after letting already-queued callbacks run: `kill()` resolves
 * only once Node has seen the browser exit, so its `exited` promise must have settled by then.
 */
async function settled(promise: Promise<unknown> | undefined): Promise<boolean> {
  if (promise === undefined) return false;
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  return done;
}

const browserPath = findChromium().path;
const browserRequired = Boolean(process.env['CI']) || process.env['PRISM_REQUIRE_BROWSER'] === '1';
if (browserPath === undefined && !browserRequired) {
  console.warn(
    '[@prismtest/web] Skipping Chromium integration tests: no Chrome, Chromium or Edge found. ' +
      'Install one or set PRISM_CHROMIUM_PATH.',
  );
}

describe.skipIf(browserPath !== undefined || !browserRequired)('Chromium availability', () => {
  it('finds a browser, which CI and PRISM_REQUIRE_BROWSER=1 require', () => {
    throw new Error(
      `No Chrome, Chromium or Edge found, and CI or PRISM_REQUIRE_BROWSER=1 requires one. Looked in: ${findChromium().searched.join(', ')}. Set PRISM_CHROMIUM_PATH.`,
    );
  });
});
/**
 * Processes of a process group that are still running (POSIX). Zombies do not count: in
 * containers whose PID 1 does not reap orphans, exited renderers stay as zombies.
 */
function liveProcessesInGroup(pgid: number): string[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, group, stat]) => group === String(pgid) && stat !== undefined && !stat.startsWith('Z'),
    )
    .map(([pid]) => pid ?? '');
}

const canRunHeaded =
  process.platform !== 'linux' || Boolean(process.env['DISPLAY'] ?? process.env['WAYLAND_DISPLAY']);

const PAGE = `<!doctype html>
<html><head><title>Prism test page</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #overlay { position: fixed; inset: 0; background: rgba(0,0,0,.3); display: none; }
  .far { display: block; margin-top: 2000px; }
</style></head>
<body>
  <h1>Checkout</h1>
  <label for="name">Name</label>
  <input id="name" data-testid="name" placeholder="Your name">
  <input id="secret" type="password" aria-label="Secret">
  <button data-testid="pay" onclick="document.getElementById('out').textContent = 'Paid by ' + document.getElementById('name').value">Pay <span class="icon">now</span></button>
  <button data-testid="off" disabled>Disabled</button>
  <button data-testid="cover" onclick="document.getElementById('overlay').style.display = 'block'">Show overlay</button>
  <p id="out" data-testid="out">Not paid</p>
  <input type="checkbox" data-testid="agree" aria-label="Agree">
  <input data-testid="locked" readonly value="fixed" aria-label="Locked">
  <input data-testid="name-off" disabled aria-label="Name off">
  <div data-testid="note-ro" contenteditable="true" aria-readonly="true" aria-label="Note">fixed note</div>
  <input type="foo" data-testid="odd" aria-label="Odd">
  <ul id="list" data-testid="list"><li data-testid="row">Order 1</li></ul>
  <button data-testid="rename" onclick="document.querySelector('[data-testid=row]').textContent = 'Order 2'">Rename</button>
  <button data-testid="remove" onclick="document.querySelector('[data-testid=row]').remove()">Remove</button>
  <div id="overlay" data-testid="overlay"></div>
  <button class="far" data-testid="far">Far away</button>
</body></html>`;

/** A page that replaces itself with /landed shortly after loading. */
const REDIRECTING = (afterMs: number) => `<!doctype html><title>Leaving</title>
<button data-testid="leave">Leaving soon</button>
<script>setTimeout(() => location.replace('/landed'), ${afterMs});</script>`;

/**
 * A page that replaces itself with /landed only when told to: `leaveIn(ms)` arms the redirect.
 * A test that must find something on the page before it goes arms it after the find, so the find
 * never races a timer started at load.
 */
const LEAVE_ON_DEMAND = `<!doctype html><title>Leaving</title>
<button data-testid="leave">Leaving soon</button>
<script>window.leaveIn = (ms) => setTimeout(() => location.replace('/landed'), ms);</script>`;

/** DOM domain events; any of them arriving means the DOM agent is enabled. */
const DOM_EVENTS = [
  'DOM.attributeModified',
  'DOM.attributeRemoved',
  'DOM.characterDataModified',
  'DOM.childNodeCountUpdated',
  'DOM.childNodeInserted',
  'DOM.childNodeRemoved',
  'DOM.documentUpdated',
  'DOM.setChildNodes',
];

/**
 * Vitest's per-test timeout (its default; tests that launch their own browser set a longer
 * one). Tests on the shared session run under it.
 */
const TEST_TIMEOUT_MS = 5_000;
/**
 * Calls and waits in a test end this long after it starts, before {@link TEST_TIMEOUT_MS}, so a
 * hang fails at the step that hung, with a `timeout` error or the last value seen, instead of
 * as a bare test timeout.
 */
const TEST_DEADLINE_MS = TEST_TIMEOUT_MS - 500;
/**
 * Extra time a test that taps a fresh cross-origin frame gets for that tap: room for a few
 * refusals while the frame is not taking input yet (each the driver's 1 s readiness wait plus
 * its probes) on a busy runner, which the test retries like core's auto-wait (see `tapFrame`).
 * Core would wait up to its 10 s action timeout.
 */
const FRAME_TAP_ALLOWANCE_MS = 4_000;
/**
 * The deadline for one fresh cross-origin frame step: navigate, tap and read the answer
 * (normally well under 600 ms), plus {@link FRAME_TAP_ALLOWANCE_MS} for refused taps. Each step
 * starts its own, so a slow tap does not eat the time of the steps around it.
 */
const FRAME_STEP_MS = 600 + FRAME_TAP_ALLOWANCE_MS;

/** Flags for every session these tests launch. */
const LAUNCH_ARGS = ['--no-proxy-server'];

const PAGES: Record<string, string> = {
  '/busy': `<!doctype html><title>Busy</title><button data-testid="tick" data-n="0">Tick</button>
<script>setInterval(() => { const b = document.querySelector('button'); b.dataset.n = String(+b.dataset.n + 1); }, 5);</script>`,
  '/redirect': REDIRECTING(250),
  '/leave-on-demand': LEAVE_ON_DEMAND,
  '/landed': '<!doctype html><title>Landed</title><p data-testid="landed">Landed</p>',
  // Both report the body's text as the document title, which is the tree root's name.
  '/editable-body': `<!doctype html><title>Editable body</title><body contenteditable="true"><p>Note:</p>
<script>document.addEventListener('input', () => { document.title = document.body.textContent; });</script></body>`,
  '/design-mode': `<!doctype html><title>Design mode</title><body><p>Doc</p>
<script>document.designMode = 'on'; document.addEventListener('input', () => { document.title = document.body.textContent; });</script></body>`,
  // A same-origin frame: its input reports its value to the parent page.
  '/frames': `<!doctype html><title>Frames</title>
<p data-testid="mirror"></p>
<button data-testid="focus-inner" onclick="document.querySelector('iframe').contentDocument.getElementById('inner').focus()">Focus inner</button>
<button data-testid="focus-frame" onclick="const f = document.querySelector('iframe'); f.contentDocument.activeElement.blur(); f.contentWindow.focus()">Focus frame</button>
<iframe srcdoc="<input id='inner' oninput='parent.document.querySelector(&quot;[data-testid=mirror]&quot;).textContent = this.value'>"></iframe>`,
  // Requests every 20 ms, so an enabled Network domain would stream events.
  '/polling': `<!doctype html><title>Polling</title><p>Polling</p>
<script>setInterval(() => { fetch('/landed').catch(() => {}); }, 20);</script>`,
  // A text field inside a closed shadow root, focused by script.
  '/closed-shadow': `<!doctype html><title>Closed shadow</title><x-field></x-field>
<script>
  const root = document.querySelector('x-field').attachShadow({ mode: 'closed' });
  root.innerHTML = '<input aria-label="Hidden field">';
  root.querySelector('input').focus();
</script>`,
  // A field in the first legend of a disabled fieldset stays enabled; others are disabled.
  '/fieldset': `<!doctype html><title>Fieldset</title>
<fieldset disabled>
  <legend><input data-testid="in-legend" aria-label="In legend"></legend>
  <input data-testid="in-body" aria-label="In body">
</fieldset>`,
};

/** Responses that are not a 200 HTML page (protocol.md §6.3, navigation-failed). */
const SPECIAL: Record<string, { status: number; headers?: Record<string, string>; body?: string }> =
  {
    '/missing': {
      status: 404,
      headers: { 'content-type': 'text/html' },
      body: '<!doctype html><title>Missing</title><p data-testid="missing">Not here</p>',
    },
    '/broken': { status: 500 },
    '/no-content': { status: 204 },
    '/reset-content': { status: 205 },
    '/download': {
      status: 200,
      headers: {
        'content-type': 'text/plain',
        'content-disposition': 'attachment; filename="report.txt"',
      },
      body: 'report',
    },
  };

describe.skipIf(browserPath === undefined)('Chromium over CDP (real browser)', () => {
  let server: Server;
  let url: string;
  let session: DriverSession;
  const hanging: ServerResponse[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const special = SPECIAL[req.url ?? '/'];
      if (special !== undefined) {
        res.writeHead(special.status, special.headers ?? {});
        res.end(special.body ?? '');
        return;
      }
      if (req.url?.startsWith('/xframe') === true) {
        // The same server under another origin (localhost vs 127.0.0.1) serves the frame.
        const port = (server.address() as AddressInfo).port;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        const inner = `http://localhost:${port}/xframe/inner`;
        // /xframe/nested holds the cross-origin frame inside a same-origin (srcdoc) frame.
        const pressedHere =
          "document.addEventListener('mousedown', () => { top.document.querySelector('[data-testid=frame-state]').textContent = 'parent-pressed'; })";
        const frame = (req.url ?? '').startsWith('/xframe/nested')
          ? `<iframe style="position:absolute;left:0;top:0;width:400px;height:200px;border:0" srcdoc="<body style='margin:0'><iframe style='display:block;border:0;width:400px;height:200px' src='${inner}'></iframe><script>${pressedHere}</script></body>"></iframe>`
          : `<iframe style="position:absolute;left:0;top:0;width:400px;height:200px;border:0" src="${inner}"></iframe>`;
        res.end(
          (req.url ?? '').startsWith('/xframe/inner')
            ? // An out-of-process frame (localhost is another site than 127.0.0.1). It says
              // nothing when it has loaded: the driver, not the test, makes sure the browser
              // routes input to it before pressing (P0-27a). One task after each press on its
              // input it says whether that press focused the input.
              //
              // Blink focuses the input within the mousedown's own task (its default action).
              // The answer is 'focused' if the input got a focus event between the mousedown and
              // that next task, or is the focused element then; otherwise 'pressed, not
              // focused'. Neither check alone is enough: Blink fires focus events only while the
              // page itself has focus, and a focus change the browser relays from another frame
              // (another process) can arrive in the task gap and take focus away again, so one
              // task later the input is no longer focused although the press focused it (P0-27g:
              // seen on macOS CI, reproduced by moving focus between other frames while this one
              // was busy). A focus the press did not cause, such as a script focusing the input
              // later after the press's default was prevented, comes after the answer and does
              // not count.
              //
              // It also reports every blur of the input, with where focus went as far as the
              // frame can tell, so a test that finds focus gone later can name the cause, and
              // every focus-related event it sees to the top page's focus timeline (P0-27i).
              `<!doctype html><input id="far-inner" style="width:200px;height:40px">
<script>
  const input = document.getElementById('far-inner');
  let pressed = false;
  let focusedInPress = false;
  const note = (what) => top.postMessage({ timeline: Date.now() + ' frame ' + what + ' (frame hasFocus=' + document.hasFocus() + ')' }, '*');
  note('loaded');
  addEventListener('focus', (e) => { if (e.target === window) note('window focus'); });
  addEventListener('blur', (e) => { if (e.target === window) note('window blur'); });
  addEventListener('pagehide', () => note('pagehide'));
  document.addEventListener('visibilitychange', () => note('visibility ' + document.visibilityState));
  input.addEventListener('focus', () => { if (pressed) focusedInPress = true; note('input focus' + (pressed ? ' (in press)' : '')); });
  input.addEventListener('blur', (e) => {
    const to = e.relatedTarget === null ? 'null' : e.relatedTarget.tagName;
    note('input blur, relatedTarget=' + to);
    top.postMessage({ blur: 'input blurred: relatedTarget=' + to + ', frame hasFocus=' + document.hasFocus() + ', during press=' + pressed }, '*');
  });
  input.addEventListener('mousedown', () => {
    note('input mousedown');
    pressed = true;
    focusedInPress = false;
    setTimeout(() => {
      const focused = focusedInPress || document.activeElement === input;
      pressed = false;
      top.postMessage(focused ? 'focused' : 'pressed, not focused', '*');
    });
  });
</script>`
            : // The top page shows the frame's last message, or 'parent-pressed' when a press
              // meant for the frame reached a document that holds it instead. 'parent-pressed'
              // sticks: a later answer from the frame (a tap the test retried) cannot hide it.
              // 'frame-blur' shows the frame's last blur report, with which element of the top
              // page had focus when it arrived ('none' until the input loses focus).
              // 'focus-timeline' lists, with wall-clock times (shared by both processes), every
              // focus-related event of the top page and of the frame (P0-27i): window focus and
              // blur, focusin/focusout, visibility, pagehide, the frame's load, mousedown and its
              // input's focus and blur. Its first entry is the top page's own start.
              `<!doctype html><title>Cross-origin frame</title><p data-testid="frame-state" style="position:absolute;top:300px">none</p>
<p data-testid="frame-blur" style="position:absolute;top:340px">none</p>
<p data-testid="focus-timeline" style="position:absolute;top:380px;font-size:8px;width:100%;overflow-wrap:anywhere">none</p>
<script>
  const timeline = [];
  const note = (entry) => { timeline.push(entry); document.querySelector('[data-testid=focus-timeline]').textContent = timeline.join(' | '); };
  const describe = (t) => t === null ? 'null' : t === window ? 'window' : t.nodeType === 9 ? 'document' : (t.tagName || String(t)) + (t.dataset && t.dataset.testid ? '[' + t.dataset.testid + ']' : '');
  const here = (what) => note(Date.now() + ' top ' + what + ' (top hasFocus=' + document.hasFocus() + ', activeElement=' + describe(document.activeElement) + ')');
  here('loaded');
  addEventListener('focus', (e) => { if (e.target === window) here('window focus'); });
  addEventListener('blur', (e) => { if (e.target === window) here('window blur'); });
  document.addEventListener('focusin', (e) => here('focusin ' + describe(e.target)));
  document.addEventListener('focusout', (e) => here('focusout ' + describe(e.target) + ' to ' + describe(e.relatedTarget)));
  document.addEventListener('visibilitychange', () => here('visibility ' + document.visibilityState));
  const state = (text) => { const p = document.querySelector('[data-testid=frame-state]'); if (p.textContent !== 'parent-pressed') p.textContent = text; };
  const blurred = (text) => {
    const active = document.activeElement === null ? 'null' : document.activeElement.tagName;
    document.querySelector('[data-testid=frame-blur]').textContent = text + '; top page then: activeElement=' + active + ', hasFocus=' + document.hasFocus();
  };
  addEventListener('message', (e) => {
    if (typeof e.data === 'object' && e.data !== null && 'timeline' in e.data) note(String(e.data.timeline));
    else if (typeof e.data === 'object' && e.data !== null && 'blur' in e.data) blurred(String(e.data.blur));
    else state(String(e.data));
  });
  ${pressedHere};
</script>
${frame}`,
        );
        return;
      }
      if (req.url === '/echo-cookies' || req.url === '/scoped/echo-cookies') {
        // The Cookie header the page was loaded with, for the cookie tests (API-8).
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        const sent = (req.headers.cookie ?? '').replace(/[<&]/g, '');
        res.end(`<!doctype html><title>Cookies</title><p data-testid="cookies">[${sent}]</p>`);
        return;
      }
      if (req.url === '/set-cookie') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'fromServer=srv-1; Path=/; HttpOnly; SameSite=Lax',
        });
        res.end('<!doctype html><title>Set</title><p>set</p>');
        return;
      }
      if (req.url === '/hang') {
        // Never answers; the socket is destroyed in afterAll.
        hanging.push(res);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGES[req.url ?? '/'] ?? PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    // No system proxy: the DNS test must see the browser's own resolver error on every OS.
    session = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
    // Warm-up, part of setup: the first navigation to the test server starts a renderer
    // process for its site, and the first tree builds the accessibility tree in it. On a cold
    // CI runner that took more than 5 s (Windows, P0-27), which the first test then paid within
    // its own 5 s budget. Logged, so CI shows what a cold start costs.
    const warmUp = performance.now();
    if (session.navigate === undefined)
      throw new Error('the Chromium driver must implement navigate');
    // Not through `call()`: setup has its own 60 s budget, which a cold start needs.
    await session.navigate(url);
    await session.tree();
    console.info(
      `[chromium.integration] warm-up (first navigate + tree) took ${Math.round(performance.now() - warmUp)} ms`,
    );
  }, 60_000);

  // Every call on the shared session goes through `call()`: the running test's signal and a
  // budget of the time left until the test's deadline. The driver's own call budgets (10 s,
  // 30 s for navigate) are longer than a test's 5 s, and Vitest does not stop a test body that
  // timed out, so its calls would keep the session busy and the next test's calls would queue
  // behind them and time out too (P0-27). Aborting them when the test ends keeps one slow call
  // to one failed test, and the deadline makes a hung call fail as a `timeout` naming that
  // call, before the test's own timeout.
  //
  // Aborting frees the session's call queue, not Chrome: a CDP command already sent keeps
  // running in the browser, and script already running in the page runs to completion. The
  // next test's calls are no longer queued behind it, but they share the browser with it.
  let testCalls = new AbortController();
  /** When the running test's calls must have ended (a `Date.now()` time). */
  let testDeadline = Date.now() + TEST_DEADLINE_MS;
  beforeEach(() => {
    testCalls = new AbortController();
    testDeadline = Date.now() + TEST_DEADLINE_MS;
  });
  afterEach(() => {
    testCalls.abort();
  });
  /**
   * Options for one call on the shared session: the test's signal, and a budget of the time left
   * until `deadline` (a `Date.now()` time), by default the test's own deadline. Each step gets
   * what is left, not a fresh budget, so the steps of a test together end before its timeout. A
   * deadline that has passed leaves 1 ms, so the call fails at once with `timeout` rather than
   * running on.
   */
  const call = (deadline = testDeadline): { signal: AbortSignal; timeoutMs: number } => ({
    signal: testCalls.signal,
    timeoutMs: Math.max(1, deadline - Date.now()),
  });

  afterAll(async () => {
    await session?.close();
    for (const res of hanging) res.destroy();
    await new Promise((resolve) => server?.close(resolve));
  });

  async function fresh(): Promise<void> {
    await session.navigate?.(url, call());
  }

  async function ref(testId: string, deadline?: number): Promise<{ ref: NodeRef; node: UiNode }> {
    const found = await session.find?.({ kind: 'testId', value: testId }, call(deadline));
    const node = found?.matches[0]?.node;
    if (found === undefined || node === undefined) throw new Error(`no node with testId ${testId}`);
    return {
      ref: { snapshotId: found.snapshotId, nodeId: node.id },
      node: { ...node, children: [] },
    };
  }

  async function textOf(testId: string, deadline?: number): Promise<string | null> {
    return (await ref(testId, deadline)).node.text;
  }

  /**
   * Records the CDP commands the driver sends from now until `stop()`, as
   * `<Date.now()> <session> <method>` lines, where the session is `page` (this session's page),
   * `browser` (no session) or `child <id>` (any other, such as an out-of-process frame's own
   * session, P0-06d), together with `Target.attachedToTarget`/`detachedFromTarget` events (with
   * the target's type), so a focus timeline (P0-27i) can be lined up with what the driver did,
   * including when a frame was paused and resumed. The page's timeline uses the same wall
   * clock. Nothing else changes.
   */
  function recordDriverCalls(): { stop: () => string[] } {
    const internals = session as unknown as { cdp: CdpConnection; sessionId: string };
    const send = internals.cdp.send;
    const lines: string[] = [];
    const tag = (sessionId: string | undefined): string =>
      sessionId === undefined
        ? 'browser'
        : sessionId === internals.sessionId
          ? 'page'
          : `child ${sessionId.slice(0, 8)}`;
    internals.cdp.send = ((method: string, params?: object, options?: { sessionId?: string }) => {
      lines.push(`${Date.now()} ${tag(options?.sessionId)} ${method}`);
      return send.call(internals.cdp, method, params, options);
    }) as typeof send;
    const offs = ['Target.attachedToTarget', 'Target.detachedFromTarget'].map((event) =>
      internals.cdp.on(event, (params, sessionId) => {
        const child = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const info = params['targetInfo'] as { type?: unknown } | undefined;
        const type = typeof info?.type === 'string' ? ` ${info.type}` : '';
        lines.push(
          `${Date.now()} ${tag(sessionId)} event ${event} child ${child.slice(0, 8)}${type}`,
        );
      }),
    );
    return {
      stop: () => {
        internals.cdp.send = send;
        for (const off of offs) off();
        return lines;
      },
    };
  }

  /**
   * The focus timeline of the cross-origin frame pages (see the fixture) merged with the
   * driver's commands, in time order, one entry per line; `unreadable: …` if it cannot be read.
   */
  async function focusTimeline(calls: readonly string[], deadline: number): Promise<string> {
    let page: string[];
    try {
      page = (await textOf('focus-timeline', deadline))?.split(' | ') ?? [];
    } catch (e) {
      page = [`unreadable: ${String(e)}`];
    }
    const at = (line: string): number => Number(/^\d+/.exec(line)?.[0] ?? Number.NaN);
    const merged = [...page, ...calls.map((c) => c.replace(/^(\d+) /, '$1 driver '))];
    merged.sort((a, b) => (at(a) || 0) - (at(b) || 0));
    return merged.join('\n');
  }

  /**
   * The first answer of the cross-origin frame pages after a press: 'focused' (the frame's
   * input took the press), 'pressed, not focused', or 'parent-pressed' (the press reached a
   * document holding the frame instead). Reads until the state is no longer 'none' or
   * `deadline` (a `Date.now()` time) passes, pacing with the driver's own idle wait (no fixed
   * sleeps), and returns the last value read, so a missing answer fails the assertion with
   * what was seen rather than as a bare timeout.
   */
  async function pressAnswer(deadline: number): Promise<string | null> {
    let value = await textOf('frame-state', deadline);
    while (value === 'none' && Date.now() < deadline) {
      await session.waitForIdle?.({ maxWaitMs: 100, quietMs: 20, ...call(deadline) });
      value = await textOf('frame-state', deadline);
    }
    return value;
  }

  /**
   * Taps `point` over a fresh cross-origin frame, retrying as core's `act` retries the same
   * refusal for node targets, and answers how many times the driver refused because the frame
   * was not taking input yet.
   *
   * Without `settle` the driver waits at most 1 s for the frame to take input, then refuses
   * before pressing with a retryable `not-interactable`/`unstable` (`details.frame`
   * `'not-taking-input'`, protocol.md §7.1). That is a normal outcome on a busy machine, not a
   * failure: core's `act` sends actions without `settle` and retries retryable errors until its
   * action timeout (10 s). Passing a `settle` instead would not model a real caller (core puts
   * `settle` on the resolving `findElements`, never on the action), and its `maxWaitMs` is shared
   * with the idle wait, so on a page that is not idle readiness would get less time, not more.
   * So this retries that one refusal, and only it, until `deadline`; the driver's own readiness
   * wait paces the retries (no sleeps). Every other error, and a refusal once `deadline` has
   * passed, fails the test. After each refusal the page must still say 'none': no press reached
   * the parent, which answers synchronously. That does not prove the frame got no press: the
   * frame answers asynchronously (a task after the press, then via postMessage), so a press that
   * landed in the frame during a refused attempt may arrive after this check reads 'none'. Such
   * a stray press shows up as the frame's answer, which the caller checks. 'parent-pressed'
   * sticks, so a press that reached the parent is never hidden by a later answer, and it is
   * never retried.
   */
  async function tapFrame(point: { x: number; y: number }, deadline: number): Promise<number> {
    for (let refused = 0; ; refused++) {
      try {
        await session.tap({ point }, call(deadline));
        return refused;
      } catch (error) {
        const notTakingInput =
          isPrismError(error, 'not-interactable') &&
          error.retryable &&
          error.reason === 'unstable' &&
          error.details['frame'] === 'not-taking-input';
        if (!notTakingInput || Date.now() >= deadline) throw error;
        let state: string | null;
        try {
          state = await textOf('frame-state', deadline);
        } catch (readError) {
          // Reading the page failed (usually out of time): report the refusal first, then why
          // the read failed.
          throw new Error(
            `frame tap refused ${refused + 1}x (not taking input yet), last: ${String(error)}; ` +
              `reading the page then failed: ${String(readError)}`,
            { cause: error },
          );
        }
        expect(state).toBe('none');
      }
    }
  }

  const allChecks = {
    visible: true,
    enabled: true,
    onScreen: true,
    unobscured: true,
    stableMs: 50,
  };

  it('launches headless and describes the browser', () => {
    expect(session.info.platform).toBe('web');
    expect(session.info.id).toMatch(/^[a-z2-7]{8}\.sess-1$/);
    expect(session.info.device).toMatchObject({
      platform: 'web',
      model: 'desktop',
      emulator: false,
      screen: { width: 1280, height: 720, scale: 1, rotation: 0, orientation: 'landscape' },
      browser: { name: 'chromium' },
    });
    expect(session.info.device.browser?.version).toMatch(/^\d+\./);
  });

  it('navigates and captures a normalised tree', async () => {
    await fresh();
    const snapshot = await session.tree(call());
    expect(snapshot.root).toMatchObject({ role: 'document', name: 'Prism test page' });
    expect(snapshot.root.context).toMatch(/^web:[0-9A-F]+$/);
    const all = (n: UiNode): UiNode[] => [n, ...n.children.flatMap(all)];
    const nodes = all(snapshot.root);
    expect(nodes.find((n) => n.testId === 'pay')).toMatchObject({
      role: 'button',
      name: 'Pay now',
      text: 'Pay now',
      visible: true,
      onScreen: true,
      enabled: true,
    });
    expect(nodes.find((n) => n.testId === 'name')).toMatchObject({
      role: 'textbox',
      name: 'Name',
      hint: 'Your name',
    });
    expect(nodes.find((n) => n.testId === 'off')?.enabled).toBe(false);
    expect(nodes.find((n) => n.testId === 'far')).toMatchObject({ visible: true, onScreen: false });
    expect(nodes.find((n) => n.testId === 'overlay')?.visible).toBe(false);
    expect(nodes.find((n) => n.nativeType === 'h1')).toMatchObject({ role: 'heading', level: 1 });
  });

  it('finds with css, xpath and testId', async () => {
    await fresh();
    const css = await session.find?.({ kind: 'css', selector: 'button' }, call());
    expect(css?.total).toBe(6);
    expect(css?.matches.map((m) => m.node.testId)).toEqual([
      'pay',
      'off',
      'cover',
      'rename',
      'remove',
      'far',
    ]);
    const xpath = await session.find?.(
      { kind: 'xpath', expr: '//li[contains(., "Order")]' },
      { ancestors: true, ...call() },
    );
    expect(xpath?.matches[0]?.node.testId).toBe('row');
    expect(xpath?.matches[0]?.ancestors?.map((a) => a.nativeType)).toEqual([
      '#document',
      'html',
      'body',
      'ul',
    ]);
    const filtered = await session.find?.(
      { kind: 'css', selector: 'button', filter: { enabled: false } },
      call(),
    );
    expect(filtered?.matches.map((m) => m.node.testId)).toEqual(['off']);
    await expect(session.find?.({ kind: 'css', selector: '##' }, call())).rejects.toMatchObject({
      code: 'invalid-request',
    });
    await expect(session.find?.({ kind: 'role', role: 'button' }, call())).rejects.toMatchObject({
      code: 'unsupported',
    });
  });

  it('types and clicks with Input.dispatch*, and the page reacts', async () => {
    await fresh();
    const name = await ref('name');
    const typed = await session.type?.({ node: name.ref }, 'Ada', { ...call(), checks: allChecks });
    expect(typed?.method).toBe('keys');
    await session.type?.(undefined, ' Lovelace', call());
    expect((await ref('name')).node.value).toBe('Ada Lovelace');

    const pay = await ref('pay');
    const tapped = await session.tap({ node: pay.ref }, { ...call(), checks: allChecks });
    const { x, y, width, height } = pay.node.bounds;
    expect(tapped.at.x).toBeCloseTo(x + width / 2, 0);
    expect(tapped.at.y).toBeCloseTo(y + height / 2, 0);
    expect(await textOf('out')).toBe('Paid by Ada Lovelace');

    const again = await ref('name');
    await session.type?.({ node: again.ref }, 'Grace', { ...call(), mode: 'replace' });
    expect((await ref('name')).node.value).toBe('Grace');
  });

  it('never reports a password value', async () => {
    await fresh();
    const found = await session.find?.({ kind: 'css', selector: '#secret' }, call());
    const secretRef = {
      snapshotId: found?.snapshotId ?? '',
      nodeId: found?.matches[0]?.node.id ?? '',
    };
    await session.type?.({ node: secretRef }, 'hunter2', { ...call(), secret: true });
    const snapshot = await session.tree({ ...call(), include: { raw: true } });
    expect(JSON.stringify(snapshot)).not.toContain('hunter2');
  });

  it('clicks a locator target in one call and returns the match', async () => {
    await fresh();
    const result = await session.tap(
      {
        locator: { kind: 'css', selector: 'button[data-testid=pay] .icon' },
      },
      call(),
    );
    expect(result.match?.node.nativeType).toBe('span');
    expect(result.actedOn).toMatchObject({ role: 'button', nativeType: 'button' });
    expect(await textOf('out')).toBe('Paid by');
  });

  it('refuses disabled, off-screen and covered targets with the right reason', async () => {
    await fresh();
    const off = await ref('off');
    const disabled = await session
      .tap({ node: off.ref }, { ...call(), checks: allChecks })
      .catch((e: unknown) => e);
    expect(disabled).toMatchObject({ code: 'not-interactable', reason: 'disabled' });

    const far = await ref('far');
    const offScreen = await session
      .tap({ node: far.ref }, { ...call(), checks: allChecks })
      .catch((e: unknown) => e);
    expect(offScreen).toMatchObject({ code: 'not-interactable', reason: 'off-screen' });

    await session.tap({ locator: { kind: 'testId', value: 'cover' } }, call());
    const pay = await ref('pay');
    const covered = await session
      .tap({ node: pay.ref }, { ...call(), checks: allChecks })
      .catch((e: unknown) => e);
    expect(covered).toMatchObject({ code: 'not-interactable', reason: 'obscured' });
    expect((covered as Error).message).toContain('div#overlay');
    expect(await textOf('out')).toBe('Not paid');
  });

  it('detects stale nodes after the page changes (§7.2)', async () => {
    await fresh();
    const row = await ref('row');
    await session.tap({ locator: { kind: 'testId', value: 'rename' } }, call());
    const changed = await session.tap({ node: row.ref }, call()).catch((e: unknown) => e);
    expect(changed).toMatchObject({
      code: 'stale-node',
      details: { expected: { text: 'Order 1' }, actual: { text: 'Order 2' } },
    });
    const renamed = await ref('row');
    await session.tap({ locator: { kind: 'testId', value: 'remove' } }, call());
    const gone = await session.tap({ node: renamed.ref }, call()).catch((e: unknown) => e);
    expect(isPrismError(gone, 'stale-node')).toBe(true);
  });

  it('refuses to type into a checkbox (final) and a read-only field (retryable)', async () => {
    await fresh();
    const agree = await ref('agree');
    const checkbox = await session
      .type?.({ node: agree.ref }, 'x', call())
      .catch((e: unknown) => e);
    expect(checkbox).toMatchObject({
      code: 'not-interactable',
      reason: 'not-editable',
      retryable: false,
      details: { found: { role: 'checkbox', nativeType: 'input', name: 'Agree' } },
    });
    expect((checkbox as PrismError).details).not.toHaveProperty('notEditable');
    expect((checkbox as Error).message).toContain('checkbox "Agree"');
    // Refused before the click: the checkbox was not toggled.
    expect((await ref('agree')).node.checked).toBe(false);
    const locked = await ref('locked');
    const readonly = await session
      .type?.({ node: locked.ref }, 'x', call())
      .catch((e: unknown) => e);
    expect(readonly).toMatchObject({
      code: 'not-interactable',
      reason: 'disabled',
      retryable: true,
      details: { readOnly: true },
    });
    expect((readonly as Error).message).toContain('read-only');
    expect((await ref('locked')).node.value).toBe('fixed');
    // A disabled field is `disabled` without readOnly.
    const off = await ref('name-off');
    const disabled = await session.type?.({ node: off.ref }, 'x', call()).catch((e: unknown) => e);
    expect(disabled).toMatchObject({
      code: 'not-interactable',
      reason: 'disabled',
      retryable: true,
    });
    expect((disabled as PrismError).details).not.toHaveProperty('readOnly');
    // An aria-readonly contenteditable is read-only too.
    const note = await ref('note-ro');
    const ariaReadOnly = await session
      .type?.({ node: note.ref }, 'x', call())
      .catch((e: unknown) => e);
    expect(ariaReadOnly).toMatchObject({ reason: 'disabled', details: { readOnly: true } });
    // An unknown type behaves as a text field in browsers, and so here.
    const odd = await ref('odd');
    await session.type?.({ node: odd.ref }, 'ok', call());
    expect((await ref('odd')).node.value).toBe('ok');
  });

  it('types without a target into the focused field only (§7.4)', async () => {
    await fresh();
    // Nothing focused yet: retryable element-not-found with details.focused null.
    const nothing = await session.type?.(undefined, 'x', call()).catch((e: unknown) => e);
    expect(nothing).toMatchObject({
      code: 'element-not-found',
      retryable: true,
      details: { focused: null },
    });
    // A focused checkbox is not a text field: final not-editable naming it.
    await session.tap({ locator: { kind: 'testId', value: 'agree' } }, call());
    const checkbox = await session.type?.(undefined, 'x', call()).catch((e: unknown) => e);
    expect(checkbox).toMatchObject({
      code: 'not-interactable',
      reason: 'not-editable',
      retryable: false,
      details: { found: { role: 'checkbox', nativeType: 'input', name: 'Agree' } },
    });
  });

  it('types into a contenteditable body and into designMode documents, even on a page that never had focus', async () => {
    // A session of its own: nothing has tapped or focused its page, whatever ran before.
    const unfocused = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
    try {
      await unfocused.navigate?.(`${url}editable-body`);
      await unfocused.type?.(undefined, ' done');
      // The page's input listener copies the body text into the title (the root's name), so
      // this also checks that input events fired.
      expect((await unfocused.tree()).root.name).toContain('Note: done');

      await unfocused.navigate?.(`${url}design-mode`);
      await unfocused.type?.(undefined, ' edited');
      expect((await unfocused.tree()).root.name).toContain('Doc edited');
    } finally {
      await unfocused.close();
    }
  }, 60_000);

  it(
    'follows focus into same-origin frames and refuses cross-origin ones honestly',
    async () => {
      // The same-origin steps run under the test's usual deadline.
      await session.navigate?.(`${url}frames`, call());
      await session.tap({ locator: { kind: 'testId', value: 'focus-inner' } }, call());
      await session.type?.(undefined, 'in frame', call());
      expect(await textOf('mirror')).toBe('in frame');
      // Focus in the frame's document, but on its body: nothing focused.
      await session.tap({ locator: { kind: 'testId', value: 'focus-frame' } }, call());
      const nothing = await session.type?.(undefined, 'x', call()).catch((e: unknown) => e);
      expect(nothing).toMatchObject({ code: 'element-not-found', details: { focused: null } });

      // A cross-origin frame cannot be read from the page; the driver says so. A point tap
      // right after load reaches the frame's input: the driver waits until the browser routes
      // input to the frame (P0-27a), so no press lands in the parent ('parent-pressed'). If the
      // frame is not taking input within the driver's 1 s, the tap is refused and retried, as
      // core's auto-wait would (see `tapFrame`). This step gets a deadline of its own, started
      // here, with room for those retries; every call and wait in it ends by `end`, before the
      // test's timeout, so a hang fails at the step that hung rather than as a bare timeout.
      const end = Date.now() + FRAME_STEP_MS;
      const driverCalls = recordDriverCalls();
      let answer: string | null;
      let cross: unknown;
      let calls: string[];
      try {
        await session.navigate?.(`${url}xframe`, call(end));
        const refused = await tapFrame({ x: 100, y: 20 }, end);
        if (refused > 0)
          console.info(
            `[chromium.integration] frame tap refused ${refused}x (not taking input yet)`,
          );
        answer = await pressAnswer(end);
        if (answer === 'focused') {
          cross = await session.type?.(undefined, 'x', call(end)).catch((e: unknown) => e);
        }
      } finally {
        calls = driverCalls.stop();
      }
      if (answer !== 'focused') {
        expect(answer, `focus timeline:\n${await focusTimeline(calls, end)}`).toBe('focused');
      }
      // Residual risk (P0-27g): a focus change relayed from another process can take focus out
      // of the frame right after the press focused it. The fixture's answer does not hide that
      // (it was focused by the press), but then focus is no longer in the frame and `type` would
      // fail here with `element-not-found`/`nothing-focused` instead. A real user's tap-then-type
      // into a fresh cross-origin frame could hit the same, so it is not papered over: the
      // assertion names the frame's last blur report (where focus went) and the focus timeline
      // of both documents, merged with the driver's commands since the navigation, so a failure
      // here says what took focus away. Which focus change that is has not been reproduced off
      // macOS CI (P0-27i); the README of this package ("Focus leaving a fresh cross-origin
      // frame") says how to read the timeline.
      const blur = isPrismError(cross, 'unsupported')
        ? 'not read'
        : await textOf('frame-blur', end).catch((e: unknown) => `unreadable: ${String(e)}`);
      const timeline = isPrismError(cross, 'unsupported')
        ? 'not read'
        : await focusTimeline(calls, end);
      expect(
        cross,
        `type after the frame tap; frame's last blur report: ${blur}; focus timeline:\n${timeline}`,
      ).toMatchObject({
        code: 'unsupported',
        retryable: false,
        details: { feature: 'cross-origin-frame' },
      });
    },
    // The same-origin steps end by the usual deadline (TEST_DEADLINE_MS), the frame step by
    // FRAME_STEP_MS after that.
    TEST_TIMEOUT_MS + FRAME_STEP_MS,
  );

  /**
   * Taps into fresh cross-origin frames: PRISM_OOPIF_REPEAT times (default 10). A press that
   * reaches the parent is never retried; only the driver's refusal before pressing is (see
   * `tapFrame`), and every tap must end up pressing inside the frame. At least one first tap must
   * also go through unrefused (see the guard at the end).
   */
  const oopifRepeat = Number(process.env['PRISM_OOPIF_REPEAT'] ?? 10);
  it(
    'taps into a fresh out-of-process frame right after load, every time (P0-27a)',
    async () => {
      const answers: Record<string, number> = {};
      // Refused taps in all, and iterations whose first tap was refused.
      let refusals = 0;
      let refusedFirst = 0;
      for (let i = 0; i < oopifRepeat; i++) {
        const end = Date.now() + FRAME_STEP_MS;
        // Alternately the frame itself and the frame inside a same-origin frame.
        const page = i % 2 === 0 ? 'xframe' : 'xframe/nested';
        const driverCalls = recordDriverCalls();
        let pressed: string | null;
        let calls: string[];
        try {
          await session.navigate?.(`${url}${page}?${i}`, call(end));
          const refused = await tapFrame({ x: 100, y: 20 }, end);
          refusals += refused;
          if (refused > 0) refusedFirst++;
          pressed = await pressAnswer(end);
        } finally {
          calls = driverCalls.stop();
        }
        const answer = `${page}: ${String(pressed)}`;
        answers[answer] = (answers[answer] ?? 0) + 1;
        // P0-27i: whether focus already left the frame's input after the press. Not asserted
        // (the P0-27c test asserts it once, through `type`); logged with the whole timeline so
        // CI gathers evidence from every fresh frame. One read, after the answer.
        const timeline = await focusTimeline(calls, end);
        if (pressed !== 'focused' || / frame input blur/.test(timeline)) {
          console.info(
            `[chromium.integration] P0-27i: ${answer}, focus timeline (iteration ${i}):\n${timeline}`,
          );
        }
      }
      // Logged, so CI shows how often a fresh frame was not taking input within the driver's 1 s.
      console.info(
        `[chromium.integration] ${oopifRepeat} fresh-frame taps, ${refusedFirst} refused at first (${refusals} refusals in all) and retried`,
      );
      const runs = Math.ceil(oopifRepeat / 2);
      expect(answers).toEqual({
        'xframe: focused': runs,
        ...(oopifRepeat > 1 ? { 'xframe/nested: focused': oopifRepeat - runs } : {}),
      });
      // A refusal is tolerated on a busy runner, but a fresh frame normally takes input well
      // within the driver's 1 s, so if every first tap was refused the readiness wait has
      // regressed (it never sees the frame ready, or gives up too early) and retries are hiding
      // it. Loose on purpose: one tap going through is enough. With one iteration there is no
      // second tap to compare, so the guard needs at least two.
      if (oopifRepeat > 1) expect(refusedFirst).toBeLessThan(oopifRepeat);
    },
    oopifRepeat * FRAME_STEP_MS + 500,
  );

  it('answers unsupported when focus is inside a closed shadow root', async () => {
    await session.navigate?.(`${url}closed-shadow`, call());
    const err = await session.type?.(undefined, 'x', call()).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'unsupported',
      retryable: false,
      details: { feature: 'closed-shadow-root' },
    });
  });

  it('keeps a field in the first legend of a disabled fieldset enabled', async () => {
    await session.navigate?.(`${url}fieldset`, call());
    const legend = await ref('in-legend');
    await session.type?.({ node: legend.ref }, 'ok', { ...call(), checks: allChecks });
    expect((await ref('in-legend')).node.value).toBe('ok');
    const body = await ref('in-body');
    const err = await session.type?.({ node: body.ref }, 'x', call()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'not-interactable', reason: 'disabled', retryable: true });
    // Tapping applies the same rule.
    await session.tap({ node: (await ref('in-legend')).ref }, { ...call(), checks: allChecks });
  });

  it('applies filter and nth to css and xpath finds (§3.2)', async () => {
    await fresh();
    const visible = { visible: true } as const;
    // Elements with a test ID, in document order: the overlay is hidden, "far" is off-screen.
    const xpathLast = await session.find?.(
      {
        kind: 'xpath',
        expr: '//*[@data-testid]',
        filter: visible,
        nth: -1,
      },
      call(),
    );
    expect(xpathLast?.matches.map((m) => m.node.testId)).toEqual(['far']);
    const xpathOnScreen = await session.find?.(
      {
        kind: 'xpath',
        expr: '//*[@data-testid]',
        filter: { visible: true, onScreen: true },
        nth: -1,
      },
      call(),
    );
    expect(xpathOnScreen?.matches.map((m) => m.node.testId)).toEqual(['remove']);
    const xpathEnabled = await session.find?.(
      {
        kind: 'xpath',
        expr: '//button',
        filter: { enabled: true },
        nth: 1,
      },
      call(),
    );
    expect(xpathEnabled?.matches.map((m) => m.node.testId)).toEqual(['cover']);
    const cssOnScreen = await session.find?.(
      {
        kind: 'css',
        selector: 'button',
        filter: { onScreen: true },
        nth: -1,
      },
      call(),
    );
    expect(cssOnScreen?.matches.map((m) => m.node.testId)).toEqual(['remove']);
    const cssDisabled = await session.find?.(
      {
        kind: 'css',
        selector: 'button, input',
        filter: { enabled: false },
        nth: 0,
      },
      call(),
    );
    expect(cssDisabled?.matches.map((m) => m.node.testId)).toEqual(['off']);
    const none = await session.find?.({ kind: 'css', selector: 'button', nth: 99 }, call());
    expect(none?.matches).toEqual([]);
  });

  it('finds below a scope with css, xpath and testId', async () => {
    await fresh();
    // Each find takes a snapshot, so take the scope ref right before each scoped find.
    const below = async (
      scopeTestId: string,
      locator: Parameters<NonNullable<DriverSession['find']>>[0],
    ) => session.find?.(locator, { ...call(), scope: (await ref(scopeTestId)).ref });
    const css = await below('list', { kind: 'css', selector: 'li' });
    expect(css?.matches.map((m) => m.node.testId)).toEqual(['row']);
    expect((await below('list', { kind: 'xpath', expr: './/li' }))?.total).toBe(1);
    // An absolute path still only returns matches below the scope.
    expect((await below('list', { kind: 'xpath', expr: '//button' }))?.total).toBe(0);
    expect((await below('out', { kind: 'testId', value: 'row' }))?.total).toBe(0);
    expect((await below('list', { kind: 'testId', value: 'row' }))?.total).toBe(1);
  });

  it('answers tree() and waitForIdle() for the new page when the page redirects itself', async () => {
    await session.navigate?.(`${url}redirect`, call());
    const snapshot = await session.tree({ ...call(), settle: { maxWaitMs: 3_000, quietMs: 600 } });
    expect(snapshot.root.name).toBe('Landed');
    await session.navigate?.(`${url}redirect`, call());
    await expect(
      session.waitForIdle?.({ ...call(), maxWaitMs: 3_000, quietMs: 600 }),
    ).resolves.toMatchObject({
      settled: true,
    });
    expect((await session.tree(call())).root.name).toBe('Landed');
  });

  it('reports a redirect during an action’s checks as retryable stale-node', async () => {
    await session.navigate?.(`${url}leave-on-demand`, call());
    // The ref first, then the redirect. Armed at load (as /redirect does), its 250 ms had to
    // cover navigate's tail and a testId find; on a stalled runner they took longer and the find
    // already saw /landed (P0-27h). Armed between the find and the tap, a stall before the tap's
    // checks start would make it fail on the gone node instead. So it is armed by the tap's own
    // inspection: right after the driver sends the call that waits out the stability sample
    // (the only one with `stableMs`), on the same session, so the page runs it once that call
    // has started its wait. The page then leaves 250 ms into the wait, which is 4 s long so the
    // redirect has 3.75 s to commit on a stalled runner; the navigation cuts the wait short, so
    // the test still takes about 300 ms. (4 s, not more: the test's own budget is 5 s.)
    const leave = await ref('leave');
    const internals = session as unknown as { cdp: CdpConnection; sessionId: string };
    const send = internals.cdp.send;
    let armed: Promise<unknown> | undefined;
    internals.cdp.send = ((method: string, params?: object, options?: { sessionId?: string }) => {
      const sent = send.call(internals.cdp, method, params, options);
      if (
        armed === undefined &&
        method === 'Runtime.callFunctionOn' &&
        options?.sessionId === internals.sessionId &&
        JSON.stringify(params).includes('"stableMs":4000')
      ) {
        armed = send.call(
          internals.cdp,
          'Runtime.evaluate',
          { expression: 'leaveIn(250)' },
          { sessionId: internals.sessionId, signal: testCalls.signal },
        );
      }
      return sent;
    }) as typeof send;
    let err: unknown;
    try {
      err = await session
        .tap({ node: leave.ref }, { ...call(), checks: { stableMs: 4_000 } })
        .catch((e: unknown) => e);
    } finally {
      internals.cdp.send = send;
    }
    expect(armed, 'the tap sent no inspection with stableMs 4000').toBeDefined();
    await armed;
    // The navigation ended the check itself (not a node already gone before the tap), and core
    // retries it.
    expect(err).toMatchObject({
      code: 'stale-node',
      retryable: true,
      message: expect.stringContaining('navigated while the action was being checked') as string,
    });
  });

  it('reports an unreachable server as navigation-failed and a bad URL as invalid-request', async () => {
    // A port that was free a moment ago: connection refused (port 1 would be an unsafe port).
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const freePort = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
    const refused = await session
      .navigate?.(`http://127.0.0.1:${freePort}/`, call())
      .catch((e: unknown) => e);
    expect(refused).toMatchObject({
      code: 'navigation-failed',
      retryable: false,
      details: {
        url: `http://127.0.0.1:${freePort}/`,
        errorText: 'net::ERR_CONNECTION_REFUSED',
      },
    });
    expect((refused as Error).message).toContain('server is running');
    // DNS failure (.invalid never resolves).
    const dns = await session
      .navigate?.('http://prism-test.invalid/', call())
      .catch((e: unknown) => e);
    expect(dns).toMatchObject({
      code: 'navigation-failed',
      retryable: false,
      details: { url: 'http://prism-test.invalid/', errorText: 'net::ERR_NAME_NOT_RESOLVED' },
    });
    // Secrets in the URL never reach the message or details (§11 rule 9).
    const secret = await session
      .navigate?.(`http://ada:s3cret@127.0.0.1:${freePort}/login?next=/cart&token=abc123`, call())
      .catch((e: unknown) => e);
    expect(secret).toMatchObject({
      code: 'navigation-failed',
      details: { url: `http://***@127.0.0.1:${freePort}/login?next=/cart&token=***` },
    });
    expect(JSON.stringify((secret as PrismError).details)).not.toMatch(/s3cret|abc123/);
    expect((secret as Error).message).not.toMatch(/s3cret|abc123/);

    const invalid = await session
      .navigate?.('http://exa mple:abc/', call())
      .catch((e: unknown) => e);
    expect(invalid).toMatchObject({ code: 'invalid-request', retryable: false });
    const unsafe = await session
      .navigate?.('http://ada:pw@127.0.0.1:1/?key=k1', call())
      .catch((e: unknown) => e);
    expect(unsafe).toMatchObject({
      code: 'invalid-request',
      details: { url: 'http://***@127.0.0.1:1/?key=***', errorText: 'net::ERR_UNSAFE_PORT' },
    });
    expect((unsafe as Error).message).not.toMatch(/pw@|k1/);
    // Schemes the browser hands to the system are not network failures.
    for (const other of ['foo://bar', 'mailto:ada@example.com', 'javascript:void(0)']) {
      const scheme = await session.navigate?.(other, call()).catch((e: unknown) => e);
      expect(scheme).toMatchObject({ code: 'invalid-request' });
    }
    // javascript: URLs are refused before they reach the page, so they never run.
    await fresh();
    const script = await session
      .navigate?.("javascript:document.title='PWNED'", call())
      .catch((e: unknown) => e);
    expect(script).toMatchObject({ code: 'invalid-request', details: { scheme: 'javascript' } });
    expect((await session.tree(call())).root.name).toBe('Prism test page');
  });

  it('recovers at once after a navigation that timed out while the server hung', async () => {
    const started = Date.now();
    const err = await session
      .navigate?.(`${url}hang`, { ...call(), timeoutMs: 300 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'timeout', retryable: false });
    await session.navigate?.(url, call());
    const snapshot = await session.tree(call());
    expect(snapshot.root.name).toBe('Prism test page');
    expect(Date.now() - started).toBeLessThan(5_000);
    // A cancelled navigation too.
    const controller = new AbortController();
    const cancelled = session.navigate?.(`${url}hang`, {
      ...call(),
      signal: AbortSignal.any([controller.signal, call().signal]),
    });
    setTimeout(() => controller.abort(), 100);
    await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' });
    await session.navigate?.(url, call());
    expect((await session.tree(call())).root.name).toBe('Prism test page');
  });

  it('leaves the Network domain off after navigate', async () => {
    await session.navigate?.(`${url}polling`, call());
    const cdp = (session as unknown as { cdp: CdpConnection }).cdp;
    let networkEvents = 0;
    const offs = [
      'Network.requestWillBeSent',
      'Network.responseReceived',
      'Network.loadingFinished',
    ].map((name) => cdp.on(name, () => networkEvents++));
    try {
      // The page fetches every 20 ms; with the domain on, each fetch is several events.
      await session.waitForIdle?.({ ...call(), maxWaitMs: 300, quietMs: 300 });
      expect(networkEvents).toBe(0);
      // Also after a navigation that Chrome refuses (invalid URL): the domain was on while
      // Page.navigate ran, and the page kept polling.
      const invalid = await session
        .navigate?.('http://exa mple:abc/', call())
        .catch((e: unknown) => e);
      expect(invalid).toMatchObject({ code: 'invalid-request' });
      networkEvents = 0;
      await session.waitForIdle?.({ ...call(), maxWaitMs: 300, quietMs: 300 });
      expect(networkEvents).toBe(0);
    } finally {
      for (const off of offs) off();
    }
  });

  it('reads, sets and clears cookies over Storage, with the Network domain off', async () => {
    const host = new URL(url).hostname; // 127.0.0.1
    const cdp = (session as unknown as { cdp: CdpConnection }).cdp;
    await session.clearCookies?.(call());
    expect(await session.getCookies?.(call())).toEqual([]);
    try {
      await session.setCookies?.(
        [
          { name: 'sid', value: 'api-session-1', domain: host, httpOnly: true, sameSite: 'Lax' },
          // Secure cookies reach loopback hosts over http, as for the api client's jar.
          { name: 'sec', value: 's', domain: host, secure: true, sameSite: 'None' },
          { name: 'scoped', value: 'p', domain: host, path: '/scoped' },
          {
            name: 'far',
            value: 'f',
            domain: 'example.test',
            hostOnly: false,
            secure: true,
            sameSite: 'None',
            expires: Date.now() + 3_600_000,
          },
        ],
        call(),
      );
      // The Cookie header as a list. RFC 6265 orders longer paths first; cookies with equal
      // paths go by creation time, which can tie within one batch, so they compare as a set.
      const sent = async (): Promise<string[]> => {
        const text = (await textOf('cookies')) ?? '';
        return text.slice(1, -1).split('; ').filter(Boolean);
      };
      await session.navigate?.(`${url}echo-cookies`, call());
      expect((await sent()).sort()).toEqual(['sec=s', 'sid=api-session-1']);
      await session.navigate?.(`${url}scoped/echo-cookies`, call());
      const scoped = await sent();
      expect(scoped[0]).toBe('scoped=p');
      expect(scoped.slice(1).sort()).toEqual(['sec=s', 'sid=api-session-1']);

      // A cookie the page's server set comes back with its attributes.
      await session.navigate?.(`${url}set-cookie`, call());
      const forPage = await session.getCookies?.({ ...call(), urls: [url] });
      expect(forPage?.map((c) => c.name).sort()).toEqual(['fromServer', 'sec', 'sid']);
      expect(forPage?.find((c) => c.name === 'fromServer')).toEqual({
        name: 'fromServer',
        value: 'srv-1',
        domain: host,
        hostOnly: true,
        path: '/',
        secure: false,
        httpOnly: true,
        sameSite: 'Lax',
      });
      const far = await session.getCookies?.({ ...call(), domain: 'test' });
      expect(far).toHaveLength(1);
      expect(far?.[0]).toMatchObject({ name: 'far', domain: 'example.test', hostOnly: false });
      expect(Math.abs((far?.[0]?.expires ?? 0) - (Date.now() + 3_600_000))).toBeLessThan(60_000);

      // From here the page polls: an enabled Network domain would stream events.
      await session.navigate?.(`${url}polling`, call());
      let networkEvents = 0;
      const offs = ['Network.requestWillBeSent', 'Network.responseReceived'].map((name) =>
        cdp.on(name, () => networkEvents++),
      );
      try {
        // All or nothing: one cookie Chrome refuses, none set, names but no values in the error.
        const refused = await session
          .setCookies?.(
            [
              { name: 'ok', value: 'fine', domain: host },
              { name: 'bad', value: 'has;semicolon-secret', domain: host },
            ],
            call(),
          )
          .catch((e: unknown) => e);
        expect(refused).toMatchObject({ code: 'invalid-request' });
        expect((refused as PrismError).message).toContain('"ok", "bad"');
        expect((refused as PrismError).message).not.toContain('semicolon-secret');
        expect(await session.getCookies?.({ ...call(), name: 'ok' })).toEqual([]);

        // A cookie Chrome builds but its store drops (SameSite=None without Secure): refused
        // before anything is sent, naming the field; nothing set.
        const insecureNone = await session
          .setCookies?.(
            [
              { name: 'ok', value: 'fine', domain: 'example.test' },
              {
                name: 'none_insecure',
                value: 'v-secret',
                domain: 'example.test',
                sameSite: 'None',
              },
            ],
            call(),
          )
          .catch((e: unknown) => e);
        expect(insecureNone).toMatchObject({
          code: 'invalid-request',
          details: { param: 'cookies[1].secure' },
        });
        expect((insecureNone as PrismError).message).toContain('cookies[1] ("none_insecure")');
        expect((insecureNone as PrismError).message).not.toContain('v-secret');
        expect(await session.getCookies?.({ ...call(), domain: 'example.test' })).toEqual([
          expect.objectContaining({ name: 'far' }),
        ]);

        // A drop no check anticipates is caught by reading the store back: Chrome keeps at most
        // 180 cookies per domain and silently evicts down to 150. The batch is undone: new
        // cookies removed, the replaced and the evicted ones put back.
        await session.setCookies?.(
          [
            { name: 'kept', value: 'old', domain: 'many.test', httpOnly: true },
            { name: 'other', value: 'o', domain: 'many.test', path: '/o' },
          ],
          call(),
        );
        const many = Array.from({ length: 180 }, (_, i) => ({
          name: `c${i}`,
          value: `v${i}-secret`,
          domain: 'many.test',
        }));
        const dropped = await session
          .setCookies?.([{ name: 'kept', value: 'new', domain: 'many.test' }, ...many], call())
          .catch((e: unknown) => e);
        expect(dropped).toMatchObject({ code: 'invalid-request' });
        // Which ones Chrome evicts depends on access times, which can tie within one batch.
        expect((dropped as PrismError).message).toMatch(
          /^The browser did not store cookies\[\d+\] \("(?:kept|c\d+)"\), .* and \d+ more, so none/,
        );
        expect((dropped as PrismError).message).not.toContain('-secret');
        const afterUndo = await session.getCookies?.({ ...call(), domain: 'many.test' });
        expect(afterUndo?.map((c) => `${c.name}=${c.value}`).sort()).toEqual([
          'kept=old',
          'other=o',
        ]);
        expect(afterUndo?.find((c) => c.name === 'kept')).toMatchObject({ httpOnly: true });

        // Chrome canonicalises a path (percent-encoding) and a non-ASCII host (punycode); the
        // cookie still counts as stored.
        await session.setCookies?.(
          [{ name: 'enc', value: 'e', domain: 'bücher.test', path: '/a b/./c' }],
          call(),
        );
        expect(await session.getCookies?.({ ...call(), name: 'enc' })).toEqual([
          expect.objectContaining({ domain: 'xn--bcher-kva.test', path: '/a%20b/c' }),
        ]);
        await session.clearCookies?.({ ...call(), domain: 'many.test' });
        await session.clearCookies?.({ ...call(), name: 'enc' });

        // An expires in the past removes the matching cookie and stores nothing; a negative one
        // is refused (CDP would make it a session cookie).
        await session.setCookies?.([{ name: 'gone', value: 'g', domain: 'example.test' }], call());
        await session.setCookies?.(
          [
            { name: 'gone', value: '', domain: 'example.test', expires: 0 },
            { name: 'never', value: 'n', domain: 'example.test', expires: Date.now() - 1_000 },
          ],
          call(),
        );
        expect(
          (await session.getCookies?.({ ...call(), domain: 'example.test' }))
            ?.map((c) => c.name)
            .sort(),
        ).toEqual(['far']);
        const negative = await session
          .setCookies?.([{ name: 'neg', value: 'n', domain: 'example.test', expires: -5 }], call())
          .catch((e: unknown) => e);
        expect(negative).toMatchObject({
          code: 'invalid-request',
          details: { param: 'cookies[0].expires' },
        });
        expect(await session.getCookies?.({ ...call(), name: 'neg' })).toEqual([]);

        // Filtered clears: by name, then by domain (a Secure, SameSite=None domain cookie).
        await session.clearCookies?.({ ...call(), name: 'sid' });
        await session.clearCookies?.({ ...call(), domain: 'example.test' });
        expect((await session.getCookies?.(call()))?.map((c) => c.name).sort()).toEqual([
          'fromServer',
          'scoped',
          'sec',
        ]);
        await session.waitForIdle?.({ ...call(), maxWaitMs: 300, quietMs: 300 });
        expect(networkEvents).toBe(0);
      } finally {
        for (const off of offs) off();
      }
      const badFilter = await session
        .getCookies?.({ ...call(), urls: ['localhost:3000'] })
        .catch((e: unknown) => e);
      expect(badFilter).toMatchObject({ code: 'invalid-request' });
    } finally {
      await session.clearCookies?.(call());
    }
    expect(await session.getCookies?.(call())).toEqual([]);
  });

  it('keeps the source scheme and port of cookies it puts back, and clears them', async () => {
    const cdp = (session as unknown as { cdp: CdpConnection }).cdp;
    interface Raw {
      name: string;
      value: string;
      sourceScheme?: string;
      sourcePort?: number;
    }
    const raw = async (name: string): Promise<Raw[]> =>
      (await cdp.send<{ cookies: Raw[] }>('Storage.getCookies', {})).cookies.filter(
        (c) => c.name === name,
      );
    await session.clearCookies?.(call());
    try {
      // As if https://bound.test:8443 had set it: bound to the secure scheme and that port.
      await cdp.send('Storage.setCookies', {
        cookies: [
          {
            name: 'bound',
            value: 'old',
            domain: 'bound.test',
            path: '/',
            secure: true,
            httpOnly: true,
            sourceScheme: 'Secure',
            sourcePort: 8443,
          },
        ],
      });
      expect(await raw('bound')).toEqual([
        expect.objectContaining({ value: 'old', sourceScheme: 'Secure', sourcePort: 8443 }),
      ]);
      // A batch the store cannot hold (more than 180 cookies per domain) is undone: the
      // replaced cookie comes back with its scheme and port.
      const many = Array.from({ length: 180 }, (_, i) => ({
        name: `c${i}`,
        value: `v${i}`,
        domain: 'bound.test',
      }));
      const dropped = await session
        .setCookies?.(
          [{ name: 'bound', value: 'new', domain: 'bound.test', secure: true }, ...many],
          call(),
        )
        .catch((e: unknown) => e);
      expect(dropped).toMatchObject({ code: 'invalid-request' });
      expect(await raw('bound')).toEqual([
        expect.objectContaining({ value: 'old', sourceScheme: 'Secure', sourcePort: 8443 }),
      ]);
      expect((await session.getCookies?.({ ...call(), domain: 'bound.test' }))?.length).toBe(1);
      // A filtered clear removes it, and reads the store back to be sure.
      await session.clearCookies?.({ ...call(), name: 'bound' });
      expect(await raw('bound')).toEqual([]);
    } finally {
      await session.clearCookies?.(call());
    }
  });

  it('treats HTTP error statuses, downloads and 204/205 responses as successful navigations', async () => {
    await session.navigate?.(`${url}missing`, call());
    expect((await session.find?.({ kind: 'testId', value: 'missing' }, call()))?.total).toBe(1);
    // A 500 without a body shows the browser's own page; the navigation still succeeded.
    await expect(session.navigate?.(`${url}broken`, call())).resolves.toBeUndefined();

    await fresh();
    for (const path of ['download', 'no-content', 'reset-content']) {
      await expect(session.navigate?.(`${url}${path}`, call())).resolves.toBeUndefined();
      // The page stayed in place.
      expect((await session.find?.({ kind: 'testId', value: 'pay' }, call()))?.total).toBe(1);
    }
  });

  it('does not leave the DOM agent streaming events after find and tap', async () => {
    await session.navigate?.(`${url}busy`, call());
    const cdp = (session as unknown as { cdp: CdpConnection }).cdp;
    let domEvents = 0;
    const offs = DOM_EVENTS.map((name) => cdp.on(name, () => domEvents++));
    try {
      await session.find?.({ kind: 'css', selector: 'button' }, call());
      await session.find?.({ kind: 'xpath', expr: '//button' }, call());
      await session.tap({ locator: { kind: 'css', selector: 'button' } }, call());
      domEvents = 0;
      // The page changes an attribute every few ms; with the DOM agent on, each one is an event.
      await session.waitForIdle?.({ ...call(), maxWaitMs: 300, quietMs: 300 });
      expect(domEvents).toBe(0);
    } finally {
      for (const off of offs) off();
    }
  });

  it('settles before acting and reports the idle signal', async () => {
    await fresh();
    const pay = await ref('pay');
    const result = await session.tap(
      { node: pay.ref },
      { ...call(), settle: { maxWaitMs: 500, quietMs: 30 } },
    );
    expect(result.idle?.settled).toBe(true);
    const idle = await session.waitForIdle?.({ ...call(), maxWaitMs: 500, quietMs: 20 });
    expect(idle?.settled).toBe(true);
  });

  it('takes PNG and JPEG screenshots of the viewport or a region', async () => {
    await fresh();
    const png = await session.screenshot(call());
    expect(png).toMatchObject({ format: 'png', width: 1280, height: 720, scale: 1, rotation: 0 });
    expect(imageSize(png.data)).toEqual({ width: 1280, height: 720 });
    const jpeg = await session.screenshot({
      ...call(),
      format: 'jpeg',
      quality: 50,
      region: { x: 0, y: 0, width: 200, height: 100 },
    });
    expect(jpeg).toMatchObject({
      format: 'jpeg',
      width: 200,
      height: 100,
      region: { x: 0, y: 0, width: 200, height: 100 },
    });
    expect(jpeg.data[0]).toBe(0xff);
  });

  it('serialises concurrent calls on one session', async () => {
    await fresh();
    const results = await Promise.all([
      session.tree(call()),
      session.screenshot(call()),
      session.tree(call()),
    ]);
    expect(results.map((r) => ('snapshotId' in r ? 'tree' : 'shot'))).toEqual([
      'tree',
      'shot',
      'tree',
    ]);
  });

  it('honours device scale factor and viewport options', async () => {
    const hiDpi = await chromium.launch({
      headless: true,
      viewport: { width: 400, height: 300 },
      deviceScaleFactor: 2,
    });
    try {
      await hiDpi.navigate?.(url);
      expect(hiDpi.info.device.screen).toMatchObject({
        width: 400,
        height: 300,
        scale: 2,
        orientation: 'landscape',
      });
      const shot = await hiDpi.screenshot();
      expect(shot).toMatchObject({ width: 800, height: 600, scale: 2 });
      const tree = await hiDpi.tree();
      expect(tree.screen).toMatchObject({ width: 400, height: 300, scale: 2 });
    } finally {
      await hiDpi.close();
    }
  }, 60_000);

  it('closes cleanly: no browser process and no profile left, later calls fail', async () => {
    const short = (await chromium.launch({ headless: true, args: LAUNCH_ARGS })) as ChromiumSession;
    const proc = short.browserProcess;
    const pid = proc?.pid ?? -1;
    expect(pid).toBeGreaterThan(0);
    expect(existsSync(proc?.userDataDir ?? '')).toBe(true);
    // A page of a real site, so the group has a renderer besides the browser, GPU and utility
    // processes: these are what SIGKILL leaves exiting after the browser itself (P0-27b).
    await short.navigate?.(url);
    if (process.platform !== 'win32') {
      expect(liveProcessesInGroup(pid).length).toBeGreaterThan(1);
    }
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      if ((warning as NodeJS.ErrnoException).code === SHUTDOWN_WARNING_CODE) warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      await short.close();
      // Checked right after close() resolves, with no wait: close() itself waits until the
      // group is empty.
      if (process.platform !== 'win32') expect(liveProcessesInGroup(pid)).toEqual([]);
      expect(await settled(proc?.exited)).toBe(true);
      // A bare PID probe can hit another process once Windows reuses the PID (review N2).
      if (process.platform !== 'win32') expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(proc?.userDataDir ?? '')).toBe(false);
      if (process.platform === 'win32') {
        // Logged, not asserted: close() does not look for such processes after a clean exit.
        await windowsLeftovers('after a clean close', proc?.userDataDir ?? '');
      }
      await short.close();
    } finally {
      process.off('warning', onWarning);
    }
    expect(warnings).toEqual([]);
    await expect(short.tree()).rejects.toMatchObject({ code: 'session-not-found' });
  }, 60_000);

  it('kill() without Browser.close waits until no process of the browser is left', async () => {
    // The launcher's kill path on its own, without Browser.close. Closing the CDP pipe below
    // does ask Chrome to quit, so by the time kill(0) decides, the browser process may have
    // exited on its own with its children still running (P0-27m, seen on Windows): either way
    // kill() must not report cleared while any of them is left.
    if (browserPath === undefined) throw new Error('unreachable: the suite needs a browser');
    const browser = await launchBrowserProcess({
      executablePath: browserPath,
      headless: true,
      noSandbox: process.platform === 'linux' && process.getuid?.() === 0,
      args: LAUNCH_ARGS,
    });
    const pid = browser.pid ?? -1;
    const cdp = new CdpConnection(browser.transport);
    try {
      // Wait until the browser answers, so its child processes have started.
      await cdp.send('Browser.getVersion', {}, { signal: AbortSignal.timeout(TEST_DEADLINE_MS) });
    } finally {
      cdp.close();
    }
    if (process.platform !== 'win32') {
      expect(liveProcessesInGroup(pid).length).toBeGreaterThan(1);
    }
    const outcome = await browser.kill(0);
    // Names the teardown path, so a failure here says which one ran (P0-27m review).
    if (process.platform === 'win32') {
      console.log(`[chromium.integration] kill(0): ${String(browser.teardownReport())}`);
    }
    expect(outcome).toEqual({ cleared: true });
    if (process.platform !== 'win32') expect(liveProcessesInGroup(pid)).toEqual([]);
    else expect(await windowsLeftovers('after a kill', browser.userDataDir)).toEqual([]);
    expect(await settled(browser.exited)).toBe(true);
    if (process.platform !== 'win32') expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(browser.userDataDir)).toBe(false);
    // Idempotent: the same outcome again.
    expect(await browser.kill(0)).toEqual({ cleared: true });
  }, 60_000);

  it.skipIf(!canRunHeaded)(
    'launches headed too',
    async () => {
      const headed = await chromium.launch({ headless: false });
      try {
        await headed.navigate?.(url);
        expect((await headed.find?.({ kind: 'testId', value: 'pay' }))?.total).toBe(1);
        expect((await headed.screenshot()).width).toBe(1280);
      } finally {
        await headed.close();
      }
    },
    60_000,
  );

  it('fails fast with a clear error when the executable does not exist', async () => {
    const err = await chromium
      .launch({ executablePath: '/nonexistent/chrome' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'app-not-running' });
    expect((err as Error).message).toContain('/nonexistent/chrome');
  });
});
