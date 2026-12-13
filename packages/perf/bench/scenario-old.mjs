/* global process */
// Load test module for bench/engine.mjs: one GET per iteration, model from the environment.
import { loadTest } from '../dist-old/index.js';

const env = process.env;

export default loadTest({
  http: { baseURL: env.BENCH_URL },
  model: {
    type: 'constant-arrival-rate',
    rate: Number(env.BENCH_RATE),
    duration: Number(env.BENCH_DURATION_MS),
    vus: Number(env.BENCH_VUS),
    gracefulStop: '5s',
  },
  scenario: async ({ api }) => {
    await api.get('/', { name: 'get' });
  },
});
