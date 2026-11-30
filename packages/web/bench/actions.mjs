/* global console, performance, process */
// Measures web action latency against a real local Chromium (PRD: web action median < 50 ms).
// Run after a build: `pnpm --filter @prismtest/web build && pnpm --filter @prismtest/web bench`.
// Uses PRISM_CHROMIUM_PATH or a system Chrome. Each row is the full driver call as core makes
// it, including the snapshot a locator target needs.
import { createServer } from 'node:http';

import { chromium } from '../dist/index.js';

const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 50);
const rows = Array.from(
  { length: 200 },
  (_, i) => `<li data-testid="row-${i}">Row ${i} <a href="#${i}">open</a></li>`,
).join('');
const page = `<!doctype html><title>bench</title>
<input data-testid="q" placeholder="Search"><button data-testid="go" onclick="this.dataset.n = (+this.dataset.n || 0) + 1">Go</button>
<ul>${rows}</ul>`;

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

// Served over HTTP: a data: URL would be repeated in every link's accessibility node.
const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const session = await chromium.launch({ headless: true });
try {
  await session.navigate(`http://127.0.0.1:${server.address().port}/`);
  const snapshot = await session.tree();
  console.log(`page: ${snapshot.nodeCount} nodes, ${ITERATIONS} iterations per row\n`);

  await measure('tree()', () => session.tree());
  await measure('find(css)', () => session.find({ kind: 'css', selector: 'button' }));
  await measure('find(testId)', () => session.find({ kind: 'testId', value: 'go' }));
  await measure('find(css, 200 matches)', () => session.find({ kind: 'css', selector: 'li' }));
  const found = await session.find({ kind: 'testId', value: 'go' });
  const ref = { snapshotId: found.snapshotId, nodeId: found.matches[0].node.id };
  const tapNode = await measure('tap(node) with all checks', () =>
    session.tap({ node: ref }, { checks }),
  );
  const tapLocator = await measure('tap(testId locator) with all checks', () =>
    session.tap({ locator: { kind: 'testId', value: 'go' } }, { checks }),
  );
  await measure('find(testId) + tap(node): core two-step path', async () => {
    const r = await session.find({ kind: 'testId', value: 'go' });
    await session.tap(
      { node: { snapshotId: r.snapshotId, nodeId: r.matches[0].node.id } },
      { checks },
    );
  });
  await session.tap({ locator: { kind: 'testId', value: 'q' } });
  await measure('type(focused, 1 char)', () => session.type(undefined, 'a'));
  await measure('screenshot(png)', () => session.screenshot());

  // The PRD budget is for the action itself. Resolution (find/tree) is reported above; its cost
  // grows with page size (one accessibility tree per call) and is tracked separately.
  const budget = 50;
  console.log(
    `\ntap(node) median ${tapNode.toFixed(1)} ms; budget ${budget} ms: ${tapNode < budget ? 'OK' : 'OVER'}`,
  );
  console.log(
    `tap(locator) median ${tapLocator.toFixed(1)} ms (snapshot + action, for information)`,
  );
  if (tapNode >= budget) process.exitCode = 1;
} finally {
  await session.close();
  server.close();
}
