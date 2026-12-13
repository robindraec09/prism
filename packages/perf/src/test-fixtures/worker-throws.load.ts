import { isMainThread } from 'node:worker_threads';

import { loadTest } from '../index.js';

// Imports fine in the coordinator, throws while a worker imports it.
if (!isMainThread) throw new Error('database seed missing in this worker');

export default loadTest({
  model: { type: 'constant-arrival-rate', rate: 10, duration: 100, vus: 1 },
  scenario: () => undefined,
});
