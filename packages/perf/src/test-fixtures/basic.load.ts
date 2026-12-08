import { loadTest } from '../index.js';

// 200 arrivals over 500 ms; GET /hello answers "hello" (5 bytes).
export default loadTest({
  http: { baseURL: process.env['PRISM_PERF_TARGET'] },
  model: { type: 'constant-arrival-rate', rate: 400, duration: 500, vus: 20 },
  scenario: async ({ api }) => {
    const res = await api.get('/hello', { name: 'hello' });
    // The engine discards bodies by default (and still counts them).
    if (res.status !== 200 || res.body.length !== 0 || res.encodedBodySize !== 5) {
      throw new Error(
        `unexpected response ${res.status} ${res.body.length} ${res.encodedBodySize}`,
      );
    }
  },
});

/** Same, under a named export, with a read body. */
export const buffered = loadTest({
  http: { baseURL: process.env['PRISM_PERF_TARGET'] },
  model: { type: 'constant-arrival-rate', rate: 100, duration: 100, vus: 5 },
  scenario: async ({ api }) => {
    const text = await api.get('/hello', { responseBody: 'buffer' }).text();
    if (text !== 'hello') throw new Error(`body ${text}`);
  },
});
