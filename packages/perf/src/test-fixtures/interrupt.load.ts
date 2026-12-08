import { loadTest } from '../index.js';

// Iterations that only end when interrupted: 2 arrivals, both still running when the graceful
// stop (0) runs out.
export default loadTest({
  model: { type: 'constant-arrival-rate', rate: 10, duration: 200, vus: 4, gracefulStop: 0 },
  scenario: async ({ sleep }) => {
    await sleep('1h');
  },
});

export const notALoadTest = { model: {}, scenario: () => undefined };
