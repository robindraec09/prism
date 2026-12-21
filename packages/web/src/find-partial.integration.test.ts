/**
 * Real-browser checks for the snapshot-free `find` path (P0-06b): every element a find returns
 * must equal the node `tree()` gives it (fields, path, counts, ancestors), on a page full of
 * structures where page script and `DOMSnapshot` could disagree. Skipped without a browser, like
 * `chromium.integration.test.ts` (which fails the run in CI when no browser is found).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { DriverSession, FindResult, NodeMatch, UiNode, UiSnapshot } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CdpConnection } from './cdp/connection.js';
import { chromium } from './driver.js';
import { findChromium } from './launcher.js';

const browserPath = findChromium().path;

/** Start of Chrome's warning when script renders content that content-visibility skips. */
const RENDER_ACCESS = 'Rendering was performed in a subtree hidden by content-visibility';

/** Makes Chrome log {@link RENDER_ACCESS} (see {@link MODES}). */
const WARN_RENDER_ACCESS = '--enable-blink-features=WarnOnContentVisibilityRenderAccess';

/**
 * The browsers this suite runs in (P0-27h, P0-27k). Both log {@link RENDER_ACCESS}, with the
 * stack of the script responsible, whenever page script makes Chrome style or lay out content
 * that `content-visibility` skips (`getComputedStyle` or `getBoundingClientRect` of the skipped
 * heading both raise it): a direct check that the finds' page scripts never do.
 *
 * - Accessibility mode off: `--disable-renderer-accessibility` keeps the browser's own
 *   accessibility mode off whoever asks for it (a UI Automation client on a Windows runner may
 *   turn it on), so every test runs the way it does on a machine without assistive technology.
 * - Accessibility mode on: `--force-renderer-accessibility` turns it on from the start, as an
 *   assistive technology does later. Chrome then gives never-rendered `content-visibility: auto`
 *   content layout objects without laying them out; `tree()` used to count their text as
 *   rendered where `find` did not (P0-27h), and now both skip it (P0-27k). Only the first test
 *   runs here: the mode makes every page slower to load and change, and that test covers the
 *   skipped content. It checks that the mode is what the name says.
 */
const MODES = [
  {
    name: 'accessibility mode off',
    accessibility: false,
    args: [WARN_RENDER_ACCESS, '--disable-renderer-accessibility'],
  },
  {
    name: 'accessibility mode on',
    accessibility: true,
    args: [WARN_RENDER_ACCESS, '--force-renderer-accessibility'],
  },
] as const;

const TORTURE = `<!doctype html>
<html lang="en"><head><title>Torture</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  .scroller { height: 40px; overflow: auto; }
  .fixed { position: fixed; top: 4px; right: 4px; width: 90px; height: 20px; }
  .b::before { content: 'X'; }
  .spacer { height: 1500px; }
  .cv { content-visibility: auto; contain-intrinsic-size: 300px 60px; }
</style></head>
<body>
  <header class="fixed"><a href="#top" data-testid="home">Home</a></header>
  <h2>Account <span>settings</span></h2>
  <label for="email">Email</label>
  <input id="email" data-testid="email" placeholder="you@example.com" value="ada@example.com">
  <input id="pw" type="password" aria-label="Password" value="hunter2">
  <input type="checkbox" checked aria-label="News"> <input type="radio" name="r" aria-label="R">
  <input type="range" aria-label="Volume"> <input type="number" value="3" aria-label="Count">
  <input type="search" aria-label="Find"> <input type="hidden" value="h"> <input type="foo" aria-label="Odd">
  <textarea aria-label="Notes">Some notes</textarea>
  <button data-testid="save" disabled>Save <b>now</b></button>
  <button aria-hidden="true">Hidden from AT</button>
  <button style="display: none">Not rendered</button>
  <button style="visibility: hidden">Invisible</button>
  <div role="checkbox" aria-checked="mixed" aria-label="Some">Some</div>
  <div aria-disabled="true"><span>inside aria-disabled</span></div>
  <fieldset disabled><legend>Group</legend><input aria-label="In fieldset"></fieldset>
  <ul><li>First</li><li>Second <em>item</em></li><div>generic in list</div></ul>
  <ol><li><a href="#x">link item</a></li></ol>
  <div role="tablist"><button>Tab one</button><button role="tab" aria-selected="true">Tab two</button></div>
  <div class="scroller"><p>Line 1</p><p>Line 2</p><p>Line 3</p></div>
  <details><summary>More</summary><p>Hidden body</p></details>
  <details open><summary>Open</summary><p>Shown body</p></details>
  <select aria-label="Colour"><option>Red</option><optgroup label="g"><option selected>Green</option></optgroup></select>
  <select multiple aria-label="Many"><option>A</option><option selected>B</option></select>
  <table><thead><tr><th>H</th></tr></thead><tbody><tr><td>Cell <i>i</i></td></tr></tbody></table>
  <p class="b">pseudo</p>
  <div style="display: contents"><span>in contents</span></div>
  <svg width="20" height="20"><circle cx="5" cy="5" r="3"></circle><foreignObject width="10" height="10"><div>fo</div></foreignObject></svg>
  <iframe srcdoc="<b>inner</b>" title="frame"></iframe>
  <template><b>template</b></template>
  <noscript><b>noscript</b></noscript>
  <div contenteditable="true">Editable <b>bold</b></div>
  <h3 aria-level="5">Level</h3>
  <img alt="Logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
  <a>anchor without href</a>
  <p>Plain text &nbsp; with   spaces</p>
  <div id="open-host" data-testid="open-host"><span slot="s">slotted</span><em slot="nowhere">unslotted</em><b>default slotted</b></div>
  <div id="fallback-host"></div>
  <div id="nested-host"></div>
  <x-button id="x-button" data-testid="x-button">Light label</x-button>
  <div data-testid="rot" style="transform: rotate(13deg) scale(1.3); width: 77.3px">rotated text</div>
  <svg width="60" height="40"><g data-testid="svg-g"><text x="5.3" y="20.7" data-testid="svg-text">Hi</text></g></svg>
  <div aria-disabled="false"><button>aria-disabled false</button></div>
  <select disabled aria-label="Off"><option>In disabled select</option></select>
  <x-off data-testid="x-off">Internals disabled</x-off>
  <x-wrap><button data-testid="in-x-wrap">In internals-disabled wrapper</button></x-wrap>
  <div class="spacer"></div>
  <p data-testid="far">Far below</p>
  <section class="cv" data-testid="cv"><h2 data-testid="cv-h">Far section</h2><button data-testid="cv-b">Far</button><div class="scroller" data-testid="cv-scroller"><p>Far 1</p><p>Far 2</p><p>Far 3</p></div></section>
  <script>
    for (const [tag, role] of [['x-off', 'button'], ['x-wrap', 'group']]) {
      customElements.define(tag, class extends HTMLElement {
        constructor() {
          super();
          const internals = this.attachInternals();
          internals.role = role;
          internals.ariaDisabled = 'true';
        }
      });
    }
    const open = document.getElementById('open-host').attachShadow({ mode: 'open' });
    open.innerHTML = '<style>b{color:red}</style><h4 data-testid="sh-title">Shadow title</h4><slot name="s"></slot><p data-testid="sh-p">between</p><slot></slot>';
    const fb = document.getElementById('fallback-host').attachShadow({ mode: 'open' });
    fb.innerHTML = '<slot><i data-testid="fallback">fallback content</i></slot>';
    const outer = document.getElementById('nested-host').attachShadow({ mode: 'open' });
    outer.innerHTML = '<div id="inner-host"><span>light of inner</span></div>';
    outer.getElementById('inner-host').attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="deep">Deep <slot></slot></button>';
    document.getElementById('x-button').attachShadow({ mode: 'open' }).innerHTML = '<span role="button" data-testid="x-inner" tabindex="0">Shadow <slot></slot> end</span>';
  </script>
</body></html>`;

const CLOSED = `<!doctype html><title>Closed</title>
<p data-testid="dup">dup before</p>
<div id="closed-host"><span data-testid="slotted">slotted light</span><em data-testid="unslotted" slot="nowhere">unslotted</em></div>
<div id="other"><button data-testid="plain">Plain</button><p data-testid="dup">dup after</p></div>
<div><template shadowrootmode="closed"><i data-testid="declarative">declarative closed</i></template></div>
<script>
  const root = document.getElementById('closed-host').attachShadow({ mode: 'closed' });
  root.innerHTML = '<b data-testid="in-closed">inside closed</b><b data-testid="dup">dup inside</b><slot name="x"></slot><slot></slot>';
  document.querySelector('[data-testid=slotted]').slot = 'x';
</script>`;

/** A list re-rendered every millisecond, and an element moved between parents as often. */
const CHURN = `<!doctype html><title>Churn</title><ul id="u"></ul>
<div id="a"><b data-testid="mover">mover</b></div><div id="b"></div>
<script>
  const u = document.getElementById('u');
  let k = 0;
  const render = () => { u.innerHTML = Array.from({ length: 300 }, () => '<li class="row">r' + k++ + '</li>').join(''); };
  render();
  setInterval(render, 1);
  const mover = document.querySelector('[data-testid=mover]');
  setInterval(() => (mover.parentNode.id === 'a' ? document.getElementById('b') : document.getElementById('a')).appendChild(mover), 1);
</script>`;

const LARGE = `<!doctype html><title>Large</title><ul>${Array.from(
  { length: 2000 },
  (_, i) =>
    `<li data-testid="row-${i}">Row ${i} <a href="#${i}">open</a> <span>t</span> <button>x</button></li>`,
).join('')}</ul>`;

const PAGES: Record<string, string> = {
  '/torture': TORTURE,
  '/closed': CLOSED,
  '/large': LARGE,
  '/churn': CHURN,
};

function nodeAt(snapshot: UiSnapshot, path: readonly number[]): UiNode | undefined {
  let node: UiNode | undefined = snapshot.root;
  for (const index of path) node = node?.children[index];
  return node;
}

function ancestorsOf(snapshot: UiSnapshot, path: readonly number[]): unknown[] {
  const out: unknown[] = [];
  let node = snapshot.root;
  for (const index of path) {
    out.push({
      role: node.role,
      nativeType: node.nativeType,
      testId: node.testId,
      name: node.name,
      index: out.length === 0 ? 0 : (path[out.length - 1] ?? 0),
    });
    const next = node.children[index];
    if (next === undefined) break;
    node = next;
  }
  return out;
}

/** Differences between two trees, as `path field: before -> after` lines. */
function treeDiff(a: UiNode, b: UiNode, path: number[] = []): string[] {
  const out: string[] = [];
  const { children: ac, ...af } = a;
  const { children: bc, ...bf } = b;
  for (const key of new Set([...Object.keys(af), ...Object.keys(bf)])) {
    const x = JSON.stringify((af as Record<string, unknown>)[key]);
    const y = JSON.stringify((bf as Record<string, unknown>)[key]);
    if (x !== y) out.push(`${JSON.stringify(path)} ${a.nativeType} ${key}: ${x} -> ${y}`);
  }
  if (ac.length !== bc.length)
    out.push(`${JSON.stringify(path)} children: ${ac.length} -> ${bc.length}`);
  ac.forEach((child, i) => {
    const other = bc[i];
    if (other !== undefined) out.push(...treeDiff(child, other, [...path, i]));
  });
  return out;
}

/** Asserts that a find match is exactly the tree node at its path. */
function expectSameAsTree(snapshot: UiSnapshot, match: NodeMatch): void {
  const node = nodeAt(snapshot, match.path);
  expect({ path: match.path, found: node !== undefined }).toEqual({
    path: match.path,
    found: true,
  });
  if (node === undefined) return;
  const { id: _id, children, raw: _raw, ...fields } = node;
  const { id: _mid, childCount, ...matched } = match.node;
  expect({ path: match.path, ...matched }).toEqual({ path: match.path, ...fields });
  expect(childCount).toBe(children.length);
  const parent = nodeAt(snapshot, match.path.slice(0, -1));
  expect(match.siblingCount).toBe(match.path.length === 0 ? 1 : parent?.children.length);
  expect(match.ancestors).toEqual(ancestorsOf(snapshot, match.path));
}

/** One run per mode (see {@link MODES}). */
const eachMode = describe.skipIf(browserPath === undefined).each(MODES);

eachMode('find without a full snapshot (real browser, $name)', (mode) => {
  let server: Server;
  let url: string;
  let session: DriverSession;
  const sent: string[] = [];
  /** Stack traces of Chrome's render-access warnings (see {@link RENDER_ACCESS}). */
  const renderAccess: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGES[req.url ?? '/'] ?? TORTURE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    session = await chromium.launch({ headless: true, args: [...mode.args] });
    // Warm-up, part of setup (as in chromium.integration.test.ts, P0-27): the first navigation
    // starts a renderer for the test server's site and the first tree builds the accessibility
    // tree in it. On a busy Windows runner that cold start pushed the first test past its 5 s
    // budget. Setup has a 60 s budget; logged so CI shows what a cold start costs.
    const warmUp = performance.now();
    await session.navigate?.(`${url}/torture`);
    await session.tree({ maxNodes: 100_000 });
    console.info(
      `[find-partial.integration] warm-up (first navigate + tree) took ${Math.round(performance.now() - warmUp)} ms`,
    );
    const internals = session as unknown as { cdp: CdpConnection; sessionId: string };
    const cdp = internals.cdp;
    cdp.on('Log.entryAdded', (params, sessionId) => {
      const entry = params['entry'] as { text?: string; stackTrace?: unknown } | undefined;
      if (sessionId === internals.sessionId && entry?.text?.includes(RENDER_ACCESS) === true)
        renderAccess.push(JSON.stringify(entry.stackTrace ?? null));
    });
    await cdp.send('Log.enable', {}, { sessionId: internals.sessionId });
    const send = cdp.send.bind(cdp);
    cdp.send = ((method: string, ...rest: unknown[]) => {
      sent.push(method);
      return (send as (...args: unknown[]) => Promise<unknown>)(method, ...rest);
    }) as typeof cdp.send;
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    await new Promise((resolve) => server?.close(resolve));
  });

  const find = async (...args: Parameters<NonNullable<DriverSession['find']>>) => {
    const result = await session.find?.(...args);
    if (result === undefined) throw new Error('find is missing');
    return result;
  };

  it('returns, for every element, the node tree() gives it, without a full snapshot', async () => {
    await session.navigate?.(`${url}/torture`);
    // Scrolled, so bounds must be viewport-relative on both paths.
    const internals = session as unknown as { cdp: CdpConnection; sessionId: string };
    await internals.cdp.send(
      'Runtime.evaluate',
      { expression: 'scrollTo(0, 120)' },
      { sessionId: internals.sessionId },
    );
    const snapshot = await session.tree({ maxNodes: 100_000, include: { raw: true } });
    sent.length = 0;
    renderAccess.length = 0;
    const all = await find({ kind: 'css', selector: '*' }, { max: 100_000, ancestors: true });
    const doc = await find({ kind: 'xpath', expr: '/' }, { ancestors: true });
    const shadowIds = ['sh-title', 'sh-p', 'fallback', 'deep', 'x-inner', 'x-button', 'open-host'];
    const enabled = await find(
      { kind: 'css', selector: '*', filter: { enabled: true } },
      { max: 100_000 },
    );
    const disabled = await find(
      { kind: 'css', selector: '*', filter: { enabled: false } },
      { max: 100_000 },
    );
    const inShadow: FindResult[] = [];
    for (const testId of shadowIds)
      inShadow.push(await find({ kind: 'testId', value: testId }, { ancestors: true }));
    expect(
      sent.filter(
        (m) => m === 'DOMSnapshot.captureSnapshot' || m === 'Accessibility.getFullAXTree',
      ),
    ).toEqual([]);
    // The finds asked for partial accessibility nodes, and both paths have the role and the
    // disabled state that only the accessibility tree knows (set through ElementInternals).
    expect(sent).toContain('Accessibility.getPartialAXTree');
    const xOff = disabled.matches.find((m) => m.node.testId === 'x-off');
    expect(xOff?.node).toMatchObject({ role: 'button', enabled: false });
    expect(nodeAt(snapshot, xOff?.path ?? [])).toMatchObject({ role: 'button', enabled: false });

    // css '*' finds every tree node outside shadow hosts (it does not pierce shadow roots), and
    // nothing that is not in the tree (head, script, template content, unslotted children).
    const expected: string[] = [];
    const walk = (node: UiNode, path: number[]): void => {
      if (path.length > 0) expected.push(JSON.stringify(path));
      if (node.raw?.['shadowHost'] === true) return;
      node.children.forEach((child, i) => walk(child, [...path, i]));
    };
    walk(snapshot.root, []);
    const foundPaths = new Set(all.matches.map((m) => JSON.stringify(m.path)));
    expect(expected.filter((path) => !foundPaths.has(path))).toEqual([]);
    expect(all.matches.every((m) => nodeAt(snapshot, m.path) !== undefined)).toBe(true);
    expect(all.searched).toBe(snapshot.nodeCount);
    expect(all.truncated).toBe(false);
    // filter.enabled (decided in the page where it is certain) splits the matches as tree() does.
    const enabledInTree = (wanted: boolean) =>
      all.matches
        .filter((m) => nodeAt(snapshot, m.path)?.enabled === wanted)
        .map((m) => JSON.stringify(m.path));
    expect(enabled.matches.map((m) => JSON.stringify(m.path))).toEqual(enabledInTree(true));
    expect(disabled.matches.map((m) => JSON.stringify(m.path))).toEqual(enabledInTree(false));
    expect(disabled.total).toBeGreaterThan(3);
    for (const match of [...all.matches, ...doc.matches, ...inShadow.flatMap((r) => r.matches)]) {
      expectSameAsTree(snapshot, match);
    }
    for (const result of inShadow) expect(result.total).toBe(1);
    expect(disabled.matches.some((m) => m.node.testId === 'x-off')).toBe(true);
    // The skipped section's content has no text on either path, also when it has layout
    // objects that were never laid out (P0-27k). The accessibility mode gives it those; the raw
    // capture shows that the mode is on. (With the mode off they can appear too, when the
    // driver's own accessibility queries build them: seen once in 12 runs under load.)
    if (mode.accessibility) {
      const capture = (await internals.cdp.send(
        'DOMSnapshot.captureSnapshot',
        { computedStyles: [] },
        { sessionId: internals.sessionId },
      )) as {
        strings: string[];
        documents: { nodes: { nodeValue: number[] }; layout: { nodeIndex: number[] } }[];
      };
      const page = capture.documents[0];
      expect(
        page?.layout.nodeIndex.some(
          (i) => capture.strings[page.nodes.nodeValue[i] ?? -1] === 'Far 1',
        ),
        'accessibility mode on: never-rendered text has layout objects',
      ).toBe(true);
    }
    for (const testId of ['cv-h', 'cv-b', 'cv-scroller']) {
      const found = all.matches.find((m) => m.node.testId === testId);
      expect({ testId, ...found?.node }).toMatchObject({ testId, text: null, visible: false });
      expect(nodeAt(snapshot, found?.path ?? [])).toMatchObject({
        testId,
        text: null,
        visible: false,
        scrollable: false,
      });
    }
    // None of these finds changed what the page renders (content-visibility stays skipped).
    // Chrome itself says when page script renders skipped content (with the script's stack): the
    // page scripts of the finds never do. Log events come before the answer of a later command.
    expect(renderAccess).toEqual([]);
    // And both trees agree, skipped section included: no find laid it out by other means either
    // (DOM.describeNode, Accessibility.getPartialAXTree). Nor did Chrome: its page content
    // extraction for AI features, which the launcher turns off, lays the section out about a
    // second after load; on a slow runner that came between the two trees (the same symptom as
    // P0-27h's Windows failure, reproduced under load on Linux in P0-27k; likely, not yet
    // confirmed on Windows).
    const again = await session.tree({ maxNodes: 100_000, include: { raw: true } });
    expect(
      treeDiff(snapshot.root, again.root),
      `render access: ${renderAccess.join(' | ')}`,
    ).toEqual([]);
    // The warning is live in this browser: measuring the skipped heading raises it.
    await internals.cdp.send(
      'Runtime.evaluate',
      { expression: "document.querySelector('[data-testid=cv-h]').getBoundingClientRect().top" },
      { sessionId: internals.sessionId },
    );
    expect(renderAccess.length).toBeGreaterThan(0);
    // Unslotted light children are not in the tree, so not found either.
    expect(all.matches.some((m) => m.node.text === 'unslotted')).toBe(false);
    expect(JSON.stringify(all)).not.toContain('hunter2');
  });

  // The rest runs with the accessibility mode off only (see MODES).
  if (mode.accessibility) return;

  it('finds, scopes and taps through a find snapshot of shadow content', async () => {
    await session.navigate?.(`${url}/torture`);
    const host = await find({ kind: 'testId', value: 'open-host' });
    const ref = { snapshotId: host.snapshotId, nodeId: host.matches[0]?.node.id ?? '' };
    const inHost = await find({ kind: 'testId', value: 'sh-p' }, { scope: ref });
    expect(inHost.total).toBe(1);
    const outside = await find({ kind: 'testId', value: 'home' }, { scope: ref });
    expect(outside.total).toBe(0);
    // A name-from-content host with shadow and slotted text: the tap-time fingerprint follows the
    // same flat-tree text as find, so the node is not reported stale.
    const xButton = await find({ kind: 'testId', value: 'x-inner' });
    expect(xButton.matches[0]?.node.text).toBe('Shadow Light label end');
    await expect(
      session.tap({
        node: { snapshotId: xButton.snapshotId, nodeId: xButton.matches[0]?.node.id ?? '' },
      }),
    ).resolves.toBeDefined();
  });

  it('falls back to a full snapshot around closed shadow roots, with the same answers', async () => {
    await session.navigate?.(`${url}/closed`);
    const snapshot = await session.tree({ maxNodes: 100_000 });
    // Test IDs inside closed shadow trees (attached by script, and declarative) are found, and
    // count for total, nth and searched as in tree().
    for (const testId of ['in-closed', 'declarative']) {
      const inClosed = await find({ kind: 'testId', value: testId }, { ancestors: true });
      expect(inClosed.total).toBe(1);
      expect(inClosed.searched).toBe(snapshot.nodeCount);
      for (const match of inClosed.matches) expectSameAsTree(snapshot, match);
    }
    const dups = await find({ kind: 'testId', value: 'dup' }, { ancestors: true });
    expect(dups.matches.map((m) => m.node.text)).toEqual(['dup before', 'dup inside', 'dup after']);
    const second = await find({ kind: 'testId', value: 'dup', nth: 1 });
    expect(second).toMatchObject({ total: 1, matches: [{ node: { text: 'dup inside' } }] });
    await expect(
      session.tap({ locator: { kind: 'testId', value: 'in-closed' } }),
    ).resolves.toBeDefined();
    sent.length = 0;
    const slotted = await find(
      { kind: 'css', selector: '[data-testid=slotted]' },
      { ancestors: true },
    );
    expect(sent).toContain('DOMSnapshot.captureSnapshot');
    expect(slotted.total).toBe(1);
    for (const match of slotted.matches) expectSameAsTree(snapshot, match);
    // Not in the tree: the closed root does not slot it.
    expect((await find({ kind: 'css', selector: 'em' })).total).toBe(0);
    sent.length = 0;
    // css cannot reach into closed trees; away from them it needs no snapshot.
    const plain = await find({ kind: 'css', selector: '#other button' }, { ancestors: true });
    expect(sent).not.toContain('DOMSnapshot.captureSnapshot');
    for (const match of plain.matches) expectSameAsTree(snapshot, match);
  });

  it('answers on a page that changes between round trips, never with internal', async () => {
    await session.navigate?.(`${url}/churn`);
    const errors: string[] = [];
    for (let i = 0; i < 10; i++) {
      for (const locator of [
        { kind: 'css', selector: 'li' } as const,
        { kind: 'testId', value: 'mover' } as const,
      ]) {
        try {
          const result = await find(locator, { max: 3, ancestors: true });
          for (const m of result.matches) {
            // Paths and ancestors describe one consistent tree: document, html, body, ...
            expect(m.ancestors?.[0]?.role).toBe('document');
            expect(m.ancestors).toHaveLength(m.path.length);
            expect(m.ancestors?.[2]?.nativeType).toBe('body');
          }
        } catch (err) {
          errors.push(String((err as { code?: string }).code ?? err));
        }
      }
    }
    expect(errors).toEqual([]);
  }, 60_000);

  it('searches the whole page, past 5,000 nodes, and taps there', async () => {
    await session.navigate?.(`${url}/large`);
    const last = await find({ kind: 'testId', value: 'row-1999' });
    expect(last).toMatchObject({ total: 1, truncated: false });
    expect(last.searched).toBeGreaterThan(8000);
    const buttons = await find({ kind: 'css', selector: 'button' });
    expect(buttons).toMatchObject({ total: 2000 });
    expect(buttons.matches).toHaveLength(20);
    const tapped = await session.tap({ locator: { kind: 'testId', value: 'row-1999' } });
    expect(tapped.match?.path.length).toBeGreaterThan(2);
  });
});
