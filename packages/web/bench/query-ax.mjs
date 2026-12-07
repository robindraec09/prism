/* global console, performance, process */
// Prototype for P0-06c: could `Accessibility.queryAXTree` resolve `role` (and `name`) locators
// in the browser instead of core matching them on a full `tree()`? Not used by the driver: the
// driver still answers `unsupported` for role and text, so core's matcher applies (protocol.md
// §3.2). This script measures the cost and shows the semantic gaps; the proposal is in the
// README ("Role and name in the browser: queryAXTree").
// Run after a build: `pnpm --filter @prismtest/web build && node bench/query-ax.mjs`.
import { createServer } from 'node:http';

import { chromium } from '../dist/index.js';

const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 10);

const header = `<!doctype html><title>bench</title>
<input data-testid="q" placeholder="Search"><button data-testid="go">Go</button>`;
const rows = (n) =>
  `${header}<ul>${Array.from(
    { length: n },
    (_, i) =>
      `<li data-testid="row-${i}">Row ${i} <a href="#${i}">open</a> <span>t</span> <button>x</button></li>`,
  ).join('')}</ul>`;

// Where the browser's answer and core's matcher (on tree()) disagree.
const gaps = `<!doctype html><title>gaps</title>
<button>Save draft</button>
<button style="display: none">Save hidden</button>
<button aria-hidden="true">Save from AT</button>
<div role="tablist"><button>Tab-like</button></div>
<table><tr><td>Cell</td></tr></table>
<div role="gridcell">Grid cell</div>
<ul><div>generic in list</div></ul>
<img alt="Logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
<button>SAVE&nbsp;now</button>`;

const pages = { small: rows(200), large: rows(2000), gaps };
const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(pages[(req.url ?? '/').slice(1)] ?? gaps);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const session = await chromium.launch({ headless: true });
const send = (method, params = {}) =>
  session.cdp.send(method, params, { sessionId: session.sessionId });

async function median(fn) {
  await fn();
  const samples = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

const all = (node) => [node, ...node.children.flatMap(all)];
const fold = (s) => s.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();

try {
  for (const name of ['small', 'large']) {
    await session.navigate(`${base}/${name}`);
    const { result } = await send('Runtime.evaluate', { expression: 'document' });
    const doc = result.objectId;
    const query = (params) => send('Accessibility.queryAXTree', { objectId: doc, ...params });
    const tree = await median(() => session.tree({ maxNodes: 100_000 }));
    const byRole = await median(() => query({ role: 'button' }));
    const byRoleName = await median(() => query({ role: 'button', accessibleName: 'Go' }));
    const li = await send('Runtime.evaluate', { expression: 'document.querySelector("li")' });
    const scoped = await median(() =>
      send('Accessibility.queryAXTree', { objectId: li.result.objectId, role: 'link' }),
    );
    const snapshot = await session.tree({ maxNodes: 100_000 });
    console.log(
      `${name} (${snapshot.nodeCount} nodes): tree() ${tree.toFixed(1)} ms; ` +
        `queryAXTree role=button ${byRole.toFixed(1)} ms; role+name ${byRoleName.toFixed(1)} ms; ` +
        `one <li> subtree ${scoped.toFixed(1)} ms`,
    );
  }

  await session.navigate(`${base}/gaps`);
  const { result } = await send('Runtime.evaluate', { expression: 'document' });
  const snapshot = await session.tree();
  const nodes = all(snapshot.root);
  const core = (role, text) =>
    nodes
      .filter((n) => n.role === role && (text === undefined || fold(n.name ?? '').includes(text)))
      .map((n) => n.name ?? `<${n.nativeType}>`);
  const browser = async (role, accessibleName) =>
    (
      await send('Accessibility.queryAXTree', {
        objectId: result.objectId,
        ...(role === undefined ? {} : { role }),
        ...(accessibleName === undefined ? {} : { accessibleName }),
      })
    ).nodes.map((n) => `${n.role?.value}:${n.name?.value ?? ''}`);
  console.log('\nsemantic gaps (core on tree() | queryAXTree):');
  console.log('role button          ', core('button'), '|', await browser('button'));
  console.log(
    'role button, name ~save',
    core('button', 'save'),
    '|',
    await browser('button', 'Save'),
  );
  console.log('role tab             ', core('tab'), '|', await browser('tab'));
  console.log('role cell            ', core('cell'), '|', await browser('cell'));
  console.log('role listitem        ', core('listitem'), '|', await browser('listitem'));
  console.log(
    'role image           ',
    core('image'),
    '|',
    await browser('image'),
    await browser('img'),
  );
} finally {
  await session.close();
  server.close();
}
