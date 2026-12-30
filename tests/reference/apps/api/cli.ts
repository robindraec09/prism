/**
 * Starts the reference API server from the command line and prints one JSON line when it
 * listens: `{"url":"http://127.0.0.1:54321","emulatorUrl":"http://10.0.2.2:54321","port":54321}`.
 * Stops on SIGINT, SIGTERM or when stdin closes (so a parent process that dies takes it along).
 *
 *     node tests/reference/apps/api/cli.ts [--host 127.0.0.1] [--port 0]
 *
 * Node 22.18+ runs TypeScript directly; on Node 22.12 to 22.17 add `--experimental-strip-types`.
 */
import { parseArgs } from 'node:util';

import { startReferenceApi } from './server.ts';

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '0' },
    'stop-on-stdin-end': { type: 'boolean', default: false },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write(`--port must be an integer from 0 to 65535, got ${values.port}\n`);
  process.exit(2);
}

const server = await startReferenceApi({ host: values.host, port });
process.stdout.write(
  `${JSON.stringify({ url: server.url, emulatorUrl: server.emulatorUrl, port: server.port })}\n`,
);

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await server.close();
  process.stdin.destroy();
  // No process.exit(): Node exits once nothing is left, which shows close() left no handle.
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
if (values['stop-on-stdin-end']) {
  process.stdin.on('end', () => void stop());
  process.stdin.resume();
}
