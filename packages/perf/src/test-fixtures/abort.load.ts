import { loadTest } from '../index.js';

// 100 arrivals over 10 s. Each iteration asks GET /hang, which the test server never answers,
// so every started iteration is still running (its request in flight) when the run is stopped,
// and is interrupted at once (graceful stop 0).
export default loadTest({
  http: { baseURL: process.env['PRISM_PERF_TARGET'] },
  model: { type: 'constant-arrival-rate', rate: 10, duration: '10s', vus: 4, gracefulStop: 0 },
  scenario: async ({ api }) => {
    await api.get('/hang', { name: 'hang' });
  },
});
