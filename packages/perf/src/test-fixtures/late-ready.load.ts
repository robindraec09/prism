import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMainThread, threadId } from 'node:worker_threads';

import { loadTest } from '../index.js';

// In a worker: write a marker file into PRISM_PERF_MARKERS, then finish importing 300 ms later,
// so the test can see every worker almost ready and block the coordinator's thread while their
// `ready` messages queue up.
const markers = process.env['PRISM_PERF_MARKERS'];
if (!isMainThread && markers !== undefined) {
  writeFileSync(join(markers, String(threadId)), '');
  await sleep(300);
}

export default loadTest({
  model: { type: 'constant-arrival-rate', rate: 10, duration: '10s', vus: 2 },
  scenario: () => undefined,
});
