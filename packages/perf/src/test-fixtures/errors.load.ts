import { loadTest } from '../index.js';

// Every iteration: one 200, one 500 (a failed request, not an exception), then a throw.
export default loadTest({
  http: { baseURL: process.env['PRISM_PERF_TARGET'] },
  model: { type: 'constant-arrival-rate', rate: 200, duration: 200, vus: 10 },
  scenario: async ({ api }) => {
    await api.get('/hello', { name: 'ok' });
    const res = await api.get('/fail?attempt=1');
    throw new Error(`boom ${res.status}`);
  },
});
