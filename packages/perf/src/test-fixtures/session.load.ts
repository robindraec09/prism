import { loadTest } from '../index.js';

// Each virtual user logs in once (as its data row's user) and must then see only its own
// session cookie: sessions must not leak between users, also not within one worker.
export default loadTest({
  http: { baseURL: process.env['PRISM_PERF_TARGET'] },
  model: { type: 'constant-arrival-rate', rate: 200, duration: 300, vus: 6 },
  data: [{ user: 'ada' }, { user: 'bob' }, { user: 'cy' }],
  scenario: async ({ api, vu, data }) => {
    if (vu.state['sid'] === undefined) {
      const res = await api.post('/login', { form: { user: data?.user ?? '' } });
      vu.state['sid'] = res.header('x-sid');
    }
    const res = await api.get('/me', { name: 'me', responseBody: 'buffer' });
    const sid = res.text();
    if (sid !== vu.state['sid'] || !sid.startsWith(`${data?.user}-`)) {
      throw new Error(`vu ${vu.id} expected session ${String(vu.state['sid'])}, server saw ${sid}`);
    }
  },
});
