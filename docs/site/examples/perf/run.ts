// run.ts: run with `node run.ts` (Node.js 22.18+) or compile it first
import { runLoadTest } from '@prismtest/perf';

const result = await runLoadTest(new URL('./checkout.load.ts', import.meta.url));

console.log('p95 of /products:', result.requests['products']?.latency.p95Ms, 'ms');
console.log('p95 from the intended start:', result.iterations.corrected.p95Ms, 'ms');
for (const warning of result.warnings) console.warn(warning.message);
