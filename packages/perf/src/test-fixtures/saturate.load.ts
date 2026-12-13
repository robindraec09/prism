import { loadTest } from '../index.js';

// One virtual user whose iterations block the worker's event loop for 60 ms each, at 100
// arrivals/s: the worker is saturated however fast the machine is.
export default loadTest({
  model: { type: 'constant-arrival-rate', rate: 100, duration: 1000, vus: 1, gracefulStop: '5s' },
  scenario: () => {
    const end = performance.now() + 60;
    while (performance.now() < end) {
      // busy
    }
  },
});
