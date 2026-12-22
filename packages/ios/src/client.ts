import { Agent, request } from 'node:http';
import { gunzipSync } from 'node:zlib';
import {
  AgentError,
  HOST_PROTOCOL,
  parseResponse,
  type ActionResult,
  type CommandRequest,
  type HelloResult,
  type Snapshot,
  type Timing,
} from './protocol.js';

/** Grace added to a command's `timeoutMs` before the host gives up (protocol.md §9.5). */
export const TRANSPORT_GRACE_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface RunnerClientOptions {
  /** Port the runner listens on (simulators share the Mac's loopback, protocol.md §4.4). */
  port: number;
  /** Per-launch bearer token. Never logged. */
  token: string;
  /** Defaults to `127.0.0.1`. */
  host?: string;
  /** `timeoutMs` of commands that do not set one. Default 10 s (protocol.md §9.5). */
  defaultTimeoutMs?: number;
}

/** Measurements of one HTTP exchange, for the P0-10 numbers. */
export interface CallStats {
  /** Host-measured round trip in ms (request write to full body read). */
  roundTripMs: number;
  /** Body bytes on the wire. */
  wireBytes: number;
  /** Decoded JSON bytes. */
  jsonBytes: number;
  /** `timing` reported by the runner. */
  timing?: Timing;
}

interface RawResponse {
  status: number;
  body: string;
  wireBytes: number;
  roundTripMs: number;
}

/**
 * HTTP client for one iOS runner (protocol.md §4.1). Keep-alive, gzip accepted, bearer token on
 * every request, never an `Origin` header.
 *
 * @example
 * ```ts
 * const client = new RunnerClient({ port: 52817, token });
 * await client.hello();
 * await client.sessionStart({ app: { id: 'io.prismtest.fixture' } });
 * const tree = await client.treeGet();
 * await client.tap(96, 108);
 * ```
 */
export class RunnerClient {
  private readonly opts: Required<RunnerClientOptions>;
  private readonly agent = new Agent({ keepAlive: true, maxSockets: 2 });
  private nextId = 1;
  /** Selected protocol version after {@link hello}. */
  selectedVersion: string = HOST_PROTOCOL.max;
  /** Active session after {@link sessionStart}. */
  session: string | undefined;
  /** Stats of the last command. */
  lastStats: CallStats | undefined;

  constructor(opts: RunnerClientOptions) {
    this.opts = { host: '127.0.0.1', defaultTimeoutMs: DEFAULT_TIMEOUT_MS, ...opts };
  }

  close(): void {
    this.agent.destroy();
  }

  private raw(
    method: 'GET' | 'POST',
    path: string,
    body: string | undefined,
    timeoutMs: number,
  ): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      const started = performance.now();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.opts.token}`,
        'Accept-Encoding': 'gzip',
      };
      let payload: Buffer | undefined;
      if (body !== undefined) {
        payload = Buffer.from(body, 'utf8');
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(payload.length);
      }
      const req = request(
        { host: this.opts.host, port: this.opts.port, method, path, headers, agent: this.agent },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', reject);
          res.on('end', () => {
            try {
              const wire = Buffer.concat(chunks);
              const decoded = res.headers['content-encoding'] === 'gzip' ? gunzipSync(wire) : wire;
              resolve({
                status: res.statusCode ?? 0,
                body: decoded.toString('utf8'),
                wireBytes: wire.length,
                roundTripMs: performance.now() - started,
              });
            } catch (e) {
              reject(e instanceof Error ? e : new Error(String(e)));
            }
          });
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`No answer from the runner within ${timeoutMs} ms`));
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  private async getJson<T>(path: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    const res = await this.raw('GET', path, undefined, timeoutMs);
    checkStatus(res.status, path);
    return JSON.parse(res.body) as T;
  }

  /** `GET /version` (unversioned). */
  version(timeoutMs?: number): Promise<{
    protocol: { min: string; max: string };
    agent: { name: string; version: string; instanceId: string };
  }> {
    return this.getJson('/version', timeoutMs);
  }

  /** `GET /v1/health`. */
  health(): Promise<{
    ok: boolean;
    instanceId: string;
    uptimeMs: number;
    session: string | null;
    running: { id: string; cmd: string; forMs: number } | null;
  }> {
    return this.getJson('/v1/health');
  }

  /**
   * Sends one command and returns its result. Throws {@link AgentError} for `ok: false`, and an
   * `agent-crashed` AgentError when the transport fails.
   */
  async command<T>(
    cmd: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<T> {
    const id = `r-${this.nextId++}`;
    const req: CommandRequest = { v: this.selectedVersion, id, cmd, params };
    if (!['hello', 'session.start', 'device.info'].includes(cmd) && this.session !== undefined) {
      req.session = this.session;
    }
    const timeoutMs = opts.timeoutMs ?? this.opts.defaultTimeoutMs;
    if (timeoutMs !== DEFAULT_TIMEOUT_MS) req.timeoutMs = timeoutMs;
    const budget = timeoutMs + TRANSPORT_GRACE_MS;
    let res: RawResponse;
    try {
      res = await this.raw('POST', '/v1/command', JSON.stringify(req), budget);
    } catch (e) {
      throw new AgentError({
        code: 'agent-crashed',
        message: `Runner did not answer ${cmd} (${e instanceof Error ? e.message : String(e)}). Check that xcodebuild is still running.`,
        retryable: true,
      });
    }
    checkStatus(res.status, '/v1/command');
    const parsed = parseResponse<T>(JSON.parse(res.body), id);
    this.lastStats = {
      roundTripMs: res.roundTripMs,
      wireBytes: res.wireBytes,
      jsonBytes: Buffer.byteLength(res.body, 'utf8'),
      ...(parsed.timing ? { timing: parsed.timing } : {}),
    };
    if (!parsed.ok) throw new AgentError(parsed.error);
    return parsed.result;
  }

  /** `hello`: negotiates the protocol version (protocol.md §5.1). */
  async hello(): Promise<HelloResult> {
    const result = await this.command<HelloResult>('hello', {
      client: { name: '@prismtest/ios', version: '0.0.0' },
      protocol: { min: HOST_PROTOCOL.min, max: HOST_PROTOCOL.max },
      want: [],
    });
    this.selectedVersion = result.protocol.selected;
    return result;
  }

  /**
   * `session.start`. With `app`, the runner launches (or relaunches) that app and targets it;
   * without, it targets springboard.
   */
  async sessionStart(
    params: { app?: { id: string; args?: string[]; env?: Record<string, string> } } = {},
    opts: { replace?: boolean; timeoutMs?: number } = {},
  ): Promise<{ session: string; launchMs: number | null }> {
    const result = await this.command<{ session: string; launchMs?: number | null }>(
      'session.start',
      { ...params, ...(opts.replace ? { replace: true } : {}) },
      opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {},
    );
    this.session = result.session;
    return { session: result.session, launchMs: result.launchMs ?? null };
  }

  async sessionStop(): Promise<void> {
    if (this.session === undefined) return;
    await this.command('session.stop');
    this.session = undefined;
  }

  treeGet(params: Record<string, unknown> = {}): Promise<Snapshot> {
    return this.command<Snapshot>('tree.get', params);
  }

  /** Taps a point in DIP. */
  tap(x: number, y: number): Promise<ActionResult> {
    return this.command<ActionResult>('action.tap', { target: { point: { x, y } } });
  }
}

function checkStatus(status: number, path: string): void {
  if (status === 200) return;
  const why: Record<number, string> = {
    401: 'unauthorized: wrong or missing token; restart the runner with a new token',
    403: 'forbidden: the runner rejected the Host or Origin header',
    404: 'not found: the runner does not serve this path or protocol major version',
    413: 'request body too large',
  };
  throw new Error(
    `Runner answered HTTP ${status} for ${path} (${why[status] ?? 'transport error'})`,
  );
}
