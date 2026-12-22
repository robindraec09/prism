/**
 * Two-host benchmark coordination in GitHub Actions (P0-22, `.github/workflows/benchmark.yml`).
 * Jobs of one run cannot pass outputs to a job that is already running, so the target job and the
 * load-generator job signal each other with artifacts of the current run, polled through the REST
 * API (`actions: read`).
 *
 *   node ci-artifacts.ts name --address 10.1.0.4 --port 18080   # prints the target artifact name
 *   node ci-artifacts.ts wait-target --timeout-min 20           # prints the target URL
 *   node ci-artifacts.ts wait --name bench-done --timeout-min 60
 *
 * Needs GITHUB_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY and GITHUB_RUN_ID (set by Actions; the
 * token has to be passed in explicitly).
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { targetArtifactName, targetUrlFromArtifact } from './reference-lib.ts';

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    address: { type: 'string' },
    port: { type: 'string', default: '18080' },
    name: { type: 'string' },
    'timeout-min': { type: 'string', default: '20' },
  },
});

const env = process.env;

async function artifactNames(): Promise<string[]> {
  const url = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/artifacts?per_page=100`;
  const res = await fetch(url, {
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GET artifacts: HTTP ${res.status}`);
  const body = (await res.json()) as { artifacts: { name: string }[] };
  return body.artifacts.map((x) => x.name);
}

/** Polls every 10 s until `pick` returns a value; exits 1 after the timeout. */
async function poll<T>(what: string, pick: (names: string[]) => T | null): Promise<T> {
  const until = Date.now() + Number(a['timeout-min']) * 60_000;
  for (;;) {
    try {
      const found = pick(await artifactNames());
      if (found !== null) return found;
    } catch (e) {
      console.error(`listing artifacts failed, retrying: ${String(e)}`);
    }
    if (Date.now() > until) {
      console.error(`gave up waiting for ${what} after ${a['timeout-min']} min`);
      process.exit(1);
    }
    await sleep(10_000);
  }
}

const cmd = positionals[0];
if (cmd === 'name') {
  if (!a.address) throw new Error('--address is required');
  console.log(targetArtifactName(a.address, a.port));
} else if (cmd === 'wait-target') {
  console.log(
    await poll('the target', (names) => {
      for (const n of names) {
        const url = targetUrlFromArtifact(n);
        if (url) return url;
      }
      return null;
    }),
  );
} else if (cmd === 'wait') {
  const name = a.name;
  if (!name) throw new Error('--name is required');
  await poll(name, (names) => (names.includes(name) ? name : null));
  console.log(name);
} else {
  throw new Error(`unknown command "${cmd}" (name | wait-target | wait)`);
}
