import { isMainThread } from 'node:worker_threads';

import { loadTest } from '../index.js';

// Imports fine in the coordinator; in a worker the import never finishes (a timer keeps the
// thread alive), so the worker never reports ready.
if (!isMainThread) {
  await new Promise(() => setInterval(() => undefined, 60_000));
}

export default loadTest({
  model: { type: 'constant-arrival-rate', rate: 10, duration: 100, vus: 1 },
  scenario: () => undefined,
});
