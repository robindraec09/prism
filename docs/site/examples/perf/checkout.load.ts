// checkout.load.ts
import { loadTest } from '@prismtest/perf';

export default loadTest({
  http: { baseURL: process.env.BASE_URL ?? 'http://localhost:3000' },
  model: { type: 'constant-arrival-rate', rate: 200, duration: '1m', vus: 100 },
  data: [{ user: 'ada' }, { user: 'bob' }], // one row per virtual user
  scenario: async ({ api, vu, data, sleep }) => {
    if (vu.iterations === 0) await api.post('/login', { form: data });
    await api.get('/products', { name: 'products' });
    await sleep('500ms'); // think time
  },
});
