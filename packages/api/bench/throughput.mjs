/* global Buffer, console, process */
// Throughput of the response body modes (PERF-5): requests per second with many requests in
// flight, for a small and a large body, comparing bare node:http with Prism's `buffer` and
// `discard` modes. Run after a build:
//   pnpm --filter @prismtest/api build && node packages/api/bench/throughput.mjs
// Client and server share one process (as in overhead.mjs), so compare rows, not absolutes.
// BENCH_COMPARE=/path/to/other/dist/index.js adds rows for another build (for example main).
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import { createHttpClient } from '../dist/index.js';

const compare =
  process.env.BENCH_COMPARE === undefined
    ? undefined
    : await import(pathToFileURL(process.env.BENCH_COMPARE).href);

const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 20_000);
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 64);
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 5);
const SIZES = { '1 KiB': 1024, '64 KiB': 64 * 1024 };

const bodies = Object.fromEntries(
  Object.entries(SIZES).map(([name, size]) => [name, Buffer.alloc(size, 0x61)]),
);
const json = Buffer.from('{"item":"value","n":12345}'.repeat(400));
const gzipped = zlib.gzipSync(json);
const gzLabel = `${gzipped.length} B -> ${(json.length / 1024).toFixed(0)} KiB`;

const server = http.createServer((req, res) => {
  req.resume();
  if (req.url === '/gzip') {
    // Negotiates like a real server: gzip only when the client asks for it.
    if (/\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gzipped);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json);
    }
    return;
  }
  const body = bodies[decodeURIComponent(req.url.slice(1))];
  res.writeHead(200, { 'content-type': 'application/octet-stream' });
  res.end(body);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const agentOptions = {
  keepAlive: true,
  maxSockets: CONCURRENCY,
  maxFreeSockets: CONCURRENCY,
  scheduling: 'lifo',
};
const bareAgent = new http.Agent(agentOptions);
function bare(path, keep) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${path}`, { agent: bareAgent }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (keep) chunks.push(chunk);
      });
      res.on('end', () => resolve(keep ? Buffer.concat(chunks).length : size));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

const prismAgent = new http.Agent(agentOptions);
const buffered = createHttpClient({ baseURL: base, agents: { http: prismAgent } });
const discard = buffered.extend({ responseBody: 'discard' });
const withHook = discard.extend({ onMetrics: () => undefined });
const identity = buffered.extend({ decompress: false });
const other =
  compare === undefined
    ? undefined
    : compare.createHttpClient({ baseURL: base, agents: { http: prismAgent } });

async function run(send) {
  let next = 0;
  const worker = async () => {
    while (next < REQUESTS) {
      next++;
      await send();
    }
  };
  const start = process.hrtime.bigint();
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const seconds = Number(process.hrtime.bigint() - start) / 1e9;
  return REQUESTS / seconds;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const cases = [];
for (const name of Object.keys(SIZES)) {
  const path = `/${encodeURIComponent(name)}`;
  cases.push(
    [`${name}  bare node:http, drain`, () => bare(path, false)],
    [`${name}  bare node:http, buffer`, () => bare(path, true)],
    [`${name}  prism buffer`, () => buffered.get(path)],
    [`${name}  prism discard`, () => discard.get(path)],
    [`${name}  prism discard + metrics hook`, () => withHook.get(path)],
  );
}
cases.push(
  [`gzip ${gzLabel}  prism buffer (decompress)`, () => buffered.get('/gzip')],
  [`gzip ${gzLabel}  prism buffer, decompress: false (identity)`, () => identity.get('/gzip')],
  [`gzip ${gzLabel}  prism discard (not decompressed)`, () => discard.get('/gzip')],
);
if (other !== undefined) {
  cases.push([`gzip ${gzLabel}  BENCH_COMPARE buffer`, () => other.get('/gzip')]);
}

// BENCH_ONLY=64 runs only the rows whose name contains "64".
const only = process.env.BENCH_ONLY;
const selected = only === undefined ? cases : cases.filter(([name]) => name.includes(only));
const results = new Map(selected.map(([name]) => [name, []]));
for (const [, send] of selected) for (let i = 0; i < 500; i++) await send(); // warm-up
for (let round = 0; round < ROUNDS; round++) {
  // Rows run in a new random order each round, so drift on a shared machine spreads evenly.
  const order = [...selected].sort(() => Math.random() - 0.5);
  for (const [name, send] of order) {
    results.get(name).push(await run(send));
  }
}

console.log(
  `${REQUESTS} requests, ${CONCURRENCY} in flight, ${ROUNDS} rounds, median requests/s (Node ${process.version}):`,
);
for (const [name, values] of results) {
  console.log(`  ${name.padEnd(48)} ${Math.round(median(values)).toString().padStart(7)} req/s`);
}

await buffered.close();
await other?.close();
bareAgent.destroy();
prismAgent.destroy();
server.close();
