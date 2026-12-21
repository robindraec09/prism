/* global console, performance, process */
// Measures web action latency against a real local Chromium (PRD: web action median < 50 ms).
// Run after a build: `pnpm --filter @prismtest/web build && pnpm --filter @prismtest/web bench`.
// Uses PRISM_CHROMIUM_PATH or a system Chrome. Each row is the full driver call as core makes
// it, including the snapshot a locator target needs. Two pages: a small one (about 400 nodes)
// and a large one (about 8,000 nodes), plus `scrollers`: the large page with every row a scroll
// container (`overflow: auto`), the worst case for tree()'s per-element scroll sizes (P0-06c).
// `BENCH_PAGES=small`, `large` or `scrollers` runs one of them (default: all three).
// testId rows include the closed-shadow-root check every testId find makes. Since P0-06d it
// reads only the subtrees added since the last find (README, "Incremental closed-root check");
// before, it read the whole DOM with `DOM.describeNode` (about 90 ms on the large page). The
// `after adding a row` row appends one element between finds, so its find describes that one
// added subtree; the time includes the `Runtime.evaluate` that adds it.
// The `frame` rows tap a point and an <iframe> node over a cross-origin (out-of-process) frame,
// which adds the input-readiness probe (P0-27a); they run with the small page. The `fresh`
// row times only the tap, right after each navigation, so it includes waiting for the frame
// to take input.
import { createServer } from 'node:http';

import { chromium } from '../dist/index.js';

const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 50);
const PAGES = (process.env.BENCH_PAGES ?? 'small,large,scrollers').split(',');

const header = `<!doctype html><title>bench</title>
<input data-testid="q" placeholder="Search"><button data-testid="go" onclick="this.dataset.n = (+this.dataset.n || 0) + 1">Go</button>`;

// 200 rows of <li> + <a>: about 400 nodes.
const small = `${header}<ul>${Array.from(
  { length: 200 },
  (_, i) => `<li data-testid="row-${i}">Row ${i} <a href="#${i}">open</a></li>`,
).join('')}</ul>`;

// 2,000 rows of <li> + <a> + <span> + <button>: about 8,000 nodes.
const large = `${header}<ul>${Array.from(
  { length: 2000 },
  (_, i) =>
    `<li data-testid="row-${i}">Row ${i} <a href="#${i}">open</a> <span class="tag">t${i % 7}</span> <button>x</button></li>`,
).join('')}</ul>`;

const checks = { visible: true, enabled: true, onScreen: true, unobscured: true, stableMs: 0 };

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { median: at(0.5), p95: at(0.95) };
}

async function measure(name, fn) {
  for (let i = 0; i < 5; i++) await fn(); // warm-up
  const samples = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  const { median, p95 } = stats(samples);
  console.log(
    `${name.padEnd(44)} median ${median.toFixed(1).padStart(6)} ms   p95 ${p95.toFixed(1).padStart(6)} ms`,
  );
  return median;
}

async function benchPage(session, url, lastRow) {
  await session.navigate(url);
  const full = await session.tree({ maxNodes: 100_000 });
  console.log(`\npage: ${full.nodeCount} nodes, ${ITERATIONS} iterations per row`);

  await measure('tree()', () => session.tree());
  await measure('find(css)', () => session.find({ kind: 'css', selector: 'button' }));
  await measure('find(testId)', () => session.find({ kind: 'testId', value: 'go' }));
  await measure('find(css, all rows)', () => session.find({ kind: 'css', selector: 'li' }));
  await measure('find(css, filter enabled)', () =>
    session.find({ kind: 'css', selector: 'button', filter: { enabled: true } }),
  );
  const last = await session.find({ kind: 'testId', value: `row-${lastRow}` });
  if (last.total !== 1) throw new Error(`row-${lastRow} not found (${last.total} matches)`);
  await measure('find(testId, last row)', () =>
    session.find({ kind: 'testId', value: `row-${lastRow}` }),
  );
  // Private fields, read here only to change the page between finds without a driver call.
  const addRow = () =>
    session.cdp.send(
      'Runtime.evaluate',
      { expression: `document.querySelector('ul').append(document.createElement('li')); 1` },
      { sessionId: session.sessionId },
    );
  await measure('find(testId) after adding a row', async () => {
    await addRow();
    await session.find({ kind: 'testId', value: 'go' });
  });
  await measure('add a row (no find, for the row above)', addRow);
  const found = await session.find({ kind: 'testId', value: 'go' });
  const ref = { snapshotId: found.snapshotId, nodeId: found.matches[0].node.id };
  const tapNode = await measure('tap(node) with all checks', () =>
    session.tap({ node: ref }, { checks }),
  );
  await measure('tap(point)', () => session.tap({ point: { x: 5, y: 5 } }));
  const tapLocator = await measure('tap(testId locator) with all checks', () =>
    session.tap({ locator: { kind: 'testId', value: 'go' } }, { checks }),
  );
  const twoStep = await measure('find(testId) + tap(node): core two-step path', async () => {
    const r = await session.find({ kind: 'testId', value: 'go' });
    await session.tap(
      { node: { snapshotId: r.snapshotId, nodeId: r.matches[0].node.id } },
      { checks },
    );
  });
  await measure('find(css) + tap(node)', async () => {
    const r = await session.find({ kind: 'css', selector: '[data-testid=go]' });
    await session.tap(
      { node: { snapshotId: r.snapshotId, nodeId: r.matches[0].node.id } },
      { checks },
    );
  });
  await session.tap({ locator: { kind: 'testId', value: 'q' } });
  await measure('type(focused, 1 char)', () => session.type(undefined, 'a'));
  await measure('screenshot(png)', () => session.screenshot());
  return { tapNode, tapLocator, twoStep };
}

// Served over HTTP: a data: URL would be repeated in every link's accessibility node.
// 2,000 rows, each its own scroll container.
const scrollers = large.replace(
  '<ul>',
  '<style>li { height: 18px; overflow: auto; white-space: nowrap }</style><ul>',
);

// A cross-origin frame: localhost is another site than 127.0.0.1, so the frame is out of process.
const framed = (port) =>
  `<!doctype html><title>bench</title><iframe data-testid="f" style="position:absolute;left:0;top:0;width:400px;height:200px;border:0" src="http://localhost:${port}/inner"></iframe>`;

async function benchFrame(session, base) {
  await session.navigate(`${base}/framed`);
  console.log(`\nframe: a cross-origin frame, ${ITERATIONS} iterations per row`);
  await measure('tap(point) over a cross-origin frame', () =>
    session.tap({ point: { x: 100, y: 20 } }),
  );
  const fresh = [];
  for (let i = 0; i < ITERATIONS; i++) {
    await session.navigate(`${base}/framed?${i}`);
    const start = performance.now();
    await session.tap({ point: { x: 100, y: 20 } });
    fresh.push(performance.now() - start);
  }
  const { median, p95 } = stats(fresh);
  console.log(
    `${'tap(point) into a fresh cross-origin frame'.padEnd(44)} median ${median.toFixed(1).padStart(6)} ms   p95 ${p95.toFixed(1).padStart(6)} ms   max ${Math.max(...fresh).toFixed(1)} ms`,
  );
  const found = await session.find({ kind: 'testId', value: 'f' });
  const ref = { snapshotId: found.snapshotId, nodeId: found.matches[0].node.id };
  await measure('tap(node) of the <iframe> with all checks', () =>
    session.tap({ node: ref }, { checks }),
  );
}

const pages = {
  small: { html: small, lastRow: 199 },
  large: { html: large, lastRow: 1999 },
  scrollers: { html: scrollers, lastRow: 1999 },
};
const server = createServer((req, res) => {
  const name = (req.url ?? '/').slice(1).split('?')[0];
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (name === 'inner') res.end('<!doctype html><input style="width:200px;height:40px">');
  else if (name === 'framed') res.end(framed(server.address().port));
  else res.end((pages[name] ?? pages.small).html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const session = await chromium.launch({ headless: true });
try {
  const budget = 50;
  for (const name of PAGES) {
    const page = pages[name];
    if (page === undefined) throw new Error(`unknown page ${name}; use small, large or scrollers`);
    const base = `http://127.0.0.1:${server.address().port}`;
    const { tapNode, tapLocator, twoStep } = await benchPage(
      session,
      `${base}/${name}`,
      page.lastRow,
    );
    // The PRD budget is for the action itself, measured on the small page. The large page is
    // for information: resolution cost grows with page size.
    console.log(
      `\n${name}: tap(node) median ${tapNode.toFixed(1)} ms; find+tap ${twoStep.toFixed(1)} ms; tap(locator) ${tapLocator.toFixed(1)} ms; budget ${budget} ms`,
    );
    if (name === 'small' && tapNode >= budget) process.exitCode = 1;
    if (name === 'small') await benchFrame(session, base);
  }
} finally {
  await session.close();
  server.close();
}
