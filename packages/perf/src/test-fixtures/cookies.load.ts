import { loadTest } from '../index.js';

// Every response sets a new session cookie (GET /cookie), so each worker thread's virtual users
// register many distinct cookie pairs: with `maxCookiePairs: 3` every thread reaches its cap.
export default loadTest({
  http: { baseURL: process.env['PRISM_PERF_TARGET'] },
  model: { type: 'constant-arrival-rate', rate: 200, duration: 300, vus: 4 },
  maxCookiePairs: 3,
  scenario: async ({ api }) => {
    await api.get('/cookie', { name: 'cookie' });
  },
});
