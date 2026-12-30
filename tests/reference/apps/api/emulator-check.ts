/**
 * Checks that an Android emulator reaches the reference API server through `10.0.2.2` (P1-47).
 * Starts the server on the host's 127.0.0.1, then sends raw HTTP requests from inside the
 * emulator with toybox `nc` over `adb shell`, and checks the answers, including that URLs the
 * server builds use the emulator's host name. Run with one booted emulator (or `ANDROID_SERIAL`):
 *
 *     node tests/reference/apps/api/emulator-check.ts
 *
 * Used by `.github/workflows/android-emulator.yml`. Exit code 0 when every check passes.
 */
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { startReferenceApi } from './server.ts';

const run = promisify(execFile);

/** A raw HTTP/1.1 response read from `nc`. */
export interface RawResponse {
  status: number;
  headers: Map<string, string>;
  body: string;
}

/** Parses a raw HTTP/1.1 response (`Connection: close`, `content-length` or to EOF). */
export function parseRawHttp(raw: string): RawResponse {
  const end = raw.indexOf('\r\n\r\n');
  if (end === -1) throw new Error(`No HTTP response head in ${JSON.stringify(raw.slice(0, 200))}`);
  const [statusLine = '', ...lines] = raw.slice(0, end).split('\r\n');
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1];
  if (status === undefined)
    throw new Error(`Not an HTTP status line: ${JSON.stringify(statusLine)}`);
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0)
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status: Number(status), headers, body: raw.slice(end + 4) };
}

/**
 * The device shell command that sends `GET path` to the host through `10.0.2.2`. Older
 * toybox `nc` (API 29) stops reading when its stdin ends, which cuts long answers, so stdin is
 * held open for `holdSeconds` while the server answers and closes the connection; `-w 10`
 * gives up after 10 s without data.
 */
export function deviceCommand(port: number, path: string, holdSeconds = 3): string {
  if (!/^\/[A-Za-z0-9/_.?=&-]*$/.test(path)) throw new Error(`Unsafe path ${path}`);
  if (!Number.isInteger(holdSeconds) || holdSeconds < 0) throw new Error('holdSeconds >= 0');
  const request = `GET ${path} HTTP/1.1\\r\\nHost: 10.0.2.2:${port}\\r\\nConnection: close\\r\\n\\r\\n`;
  return `(printf '${request}'; sleep ${holdSeconds}) | nc -w 10 10.0.2.2 ${port}`;
}

async function fromDevice(port: number, path: string): Promise<RawResponse> {
  const { stdout } = await run('adb', ['shell', deviceCommand(port, path)], {
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  return parseRawHttp(stdout);
}

/** Whether a failed device command failed because the emulator's network is not up yet. */
export function isNetworkNotReady(error: unknown): boolean {
  const text = `${(error as { stderr?: unknown }).stderr ?? ''} ${(error as Error).message ?? ''}`;
  return /Network is unreachable|No route to host/i.test(text);
}

/** Options of {@link untilNetworkReady}; the clock and sleep are injectable for tests. */
export interface NetworkWaitOptions {
  /** How long to wait for the network in ms. Default 120 000. */
  readonly timeoutMs?: number;
  /** Pause between attempts in ms. Default 2 000. */
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Called before each pause, with the attempt number that failed. */
  readonly onWait?: (attempt: number) => void;
}

/**
 * Runs `attempt` until it stops failing with "Network is unreachable". `sys.boot_completed`
 * comes before the emulator's network is up (seen on API 34 images, where the first `nc`
 * failed 3 s after boot), so the first request is retried until the network is there. Any
 * other failure, a refused connection included, is thrown at once: it is a real failure.
 */
export async function untilNetworkReady<T>(
  attempt: () => Promise<T>,
  options: NetworkWaitOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const intervalMs = options.intervalMs ?? 2_000;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (error) {
      if (!isNetworkNotReady(error) || now() + intervalMs > deadline) throw error;
      options.onWait?.(n);
      await sleep(intervalMs);
    }
  }
}

async function main(): Promise<void> {
  const server = await startReferenceApi();
  const failures: string[] = [];
  const check = (ok: boolean, message: string): void => {
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${message}\n`);
    if (!ok) failures.push(message);
  };
  try {
    const health = await untilNetworkReady(() => fromDevice(server.port, '/health'), {
      onWait: (n) => process.stdout.write(`wait the emulator's network is not up yet (try ${n})\n`),
    });
    check(
      health.status === 200,
      `GET ${server.emulatorUrl}/health answers 200 (got ${health.status})`,
    );
    check(health.body.includes('"status":"ok"'), 'the health body is {"status":"ok"}');

    const spec = await fromDevice(server.port, '/openapi.json');
    let servers: { url: string }[] | undefined;
    try {
      servers = (JSON.parse(spec.body) as { servers?: { url: string }[] }).servers;
    } catch {
      check(false, `openapi.json arrives whole (got ${spec.body.length} bytes that are not JSON)`);
    }
    check(
      servers?.[0]?.url === server.emulatorUrl,
      `openapi.json names the server as the emulator sees it (${servers?.[0]?.url ?? 'none'})`,
    );

    const redirect = await fromDevice(server.port, '/redirect/1');
    check(
      redirect.status === 302 && redirect.headers.get('location') === '/redirect/0',
      `redirects use relative locations (${redirect.status} ${redirect.headers.get('location') ?? ''})`,
    );
  } finally {
    await server.close();
  }
  if (failures.length > 0) {
    process.stderr.write(`${failures.length} check(s) failed.\n`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
