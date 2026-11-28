import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  AGENT_PACKAGE,
  buildInstrumentArgs,
  DEFAULT_DEVICE_PORT,
  maskSecrets,
  parseReadyLine,
  type Adb,
  type ReadyLine,
} from './adb.js';
import { AgentClient } from './client.js';
import type { HelloResult } from './protocol.js';

/**
 * Generates a per-launch agent token: 32 random bytes, base64url (protocol.md §11.2).
 *
 * @example
 * ```ts
 * const token = generateToken(); // 43 characters of [A-Za-z0-9_-]
 * ```
 */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Resolves with the ready line once it appears on `stream`, or rejects on timeout or when the
 * stream ends first (the instrumentation exited). Every line is passed to `onLine` already masked.
 *
 * @example
 * ```ts
 * const ready = await waitForReady(child.stdout, 30_000, [token]);
 * ```
 */
export function waitForReady(
  stream: Readable,
  timeoutMs: number,
  secrets: readonly string[] = [],
  onLine?: (line: string) => void,
): Promise<ReadyLine> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let seen = '';
    const cleanup = (): void => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = maskSecrets(buffer.slice(0, nl).replace(/\r$/, ''), secrets);
        buffer = buffer.slice(nl + 1);
        seen = (seen + line + '\n').slice(-2000);
        onLine?.(line);
        const ready = parseReadyLine(line);
        if (ready) {
          cleanup();
          resolve(ready);
          return;
        }
      }
    };
    const onEnd = (): void => {
      cleanup();
      reject(
        new Error(
          `Agent instrumentation exited before it was ready. Output:\n${seen}${maskSecrets(buffer, secrets)}`,
        ),
      );
    };
    const onError = (e: Error): void => {
      cleanup();
      reject(e);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(`Agent did not print PRISM_AGENT_READY within ${timeoutMs} ms. Output:\n${seen}`),
      );
    }, timeoutMs);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

/** Longest partial line {@link createLineMasker} buffers before emitting it (64 KiB of text). */
export const MAX_MASKER_CARRY = 64 * 1024;

/**
 * Splits a byte stream into lines and masks secrets per whole line, carrying partial lines over
 * between chunks so a secret split across two chunks is still masked.
 *
 * @example
 * ```ts
 * const masker = createLineMasker([token], (line) => console.log(line));
 * child.stdout.on('data', (c) => masker.push(c));
 * child.stdout.on('end', () => masker.flush());
 * ```
 */
export function createLineMasker(
  secrets: readonly string[],
  onLine: (line: string) => void,
  maxCarry = MAX_MASKER_CARRY,
): { push(chunk: Buffer | string): void; flush(): void } {
  // Keep fewer characters than the longest secret, so the kept tail can never hold a whole secret
  // and no secret can straddle what was emitted and what is kept.
  const keep = Math.max(0, ...secrets.map((s) => s.length - 1));
  let carry = '';
  return {
    push(chunk) {
      carry += chunk.toString();
      let nl: number;
      while ((nl = carry.indexOf('\n')) >= 0) {
        onLine(maskSecrets(carry.slice(0, nl).replace(/\r$/, ''), secrets));
        carry = carry.slice(nl + 1);
      }
      if (carry.length > maxCarry) {
        // A stream without newlines must not grow without bound: emit the masked text so far.
        const masked = maskSecrets(carry, secrets);
        onLine(masked.slice(0, masked.length - keep));
        carry = masked.slice(masked.length - keep);
      }
    },
    flush() {
      if (carry) onLine(maskSecrets(carry, secrets));
      carry = '';
    },
  };
}

export interface LaunchOptions {
  adb: Adb;
  /** Agent APK (`agent-debug.apk`). Installed when given together with `testApk`. */
  agentApk?: string;
  /** Instrumentation APK (`agent-debug-androidTest.apk`). */
  testApk?: string;
  devicePort?: number;
  /** Default 30 s (protocol.md §9.5). */
  readyTimeoutMs?: number;
  /** Receives masked instrumentation output and launcher progress. */
  log?: (line: string) => void;
}

export interface RunningAgent {
  client: AgentClient;
  hostPort: number;
  ready: ReadyLine;
  hello: HelloResult;
  /**
   * Agent start-up time in ms: from spawning `am instrument` to the `hello` answer. Excludes APK
   * installs and the force-stop of an old agent (docs/design/android-agent.md §5).
   */
  startupMs: number;
  /** Tears down: session, forward, agent process. Safe to call twice. */
  stop(): Promise<void>;
}

/**
 * Installs (optionally) and starts the agent, forwards its port and performs `hello`
 * (protocol.md §4.3).
 *
 * @example
 * ```ts
 * const agent = await launchAgent({ adb: new Adb(), agentApk, testApk });
 * await agent.client.sessionStart();
 * console.log((await agent.client.treeGet()).nodeCount);
 * await agent.stop();
 * ```
 */
export async function launchAgent(opts: LaunchOptions): Promise<RunningAgent> {
  const { adb } = opts;
  const log = opts.log ?? ((): void => undefined);
  const devicePort = opts.devicePort ?? DEFAULT_DEVICE_PORT;
  const token = generateToken();
  adb.addSecret(token);

  if (opts.agentApk && opts.testApk) {
    log(`installing ${opts.agentApk} and ${opts.testApk}`);
    await adb.install(opts.agentApk);
    await adb.install(opts.testApk);
  }
  // A previous agent would hold the device port.
  await adb.forceStop(AGENT_PACKAGE);

  const args = buildInstrumentArgs({ token, devicePort });
  log(maskSecrets(`adb ${adb.argsFor(args).join(' ')}`, [token]));
  const spawnedAt = performance.now();
  const child = adb.spawn(args);
  const stderr = createLineMasker([token], log);
  child.stderr.on('data', (d: Buffer) => stderr.push(d));
  child.stderr.on('end', () => stderr.flush());

  let hostPort: number | undefined;
  let client: AgentClient | undefined;
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    try {
      await client?.sessionStop();
    } catch {
      // The agent may already be gone.
    }
    client?.close();
    if (hostPort !== undefined) await adb.removeForward(hostPort).catch(() => undefined);
    await adb.forceStop(AGENT_PACKAGE).catch(() => undefined);
    child.kill();
  };

  try {
    const ready = await waitForReady(child.stdout, opts.readyTimeoutMs ?? 30_000, [token], log);
    // Keep draining output so the pipe never fills up; mask line by line.
    const stdout = createLineMasker([token], log);
    child.stdout.on('data', (d: Buffer) => stdout.push(d));
    child.stdout.on('end', () => stdout.flush());
    hostPort = await adb.forward(ready.port);
    log(`agent ${ready.instanceId} ready on device port ${ready.port}, host port ${hostPort}`);
    client = new AgentClient({ hostPort, token });
    const hello = await client.hello();
    if (hello.agent.instanceId !== ready.instanceId) {
      throw new Error(
        `hello came from agent ${hello.agent.instanceId}, expected ${ready.instanceId}`,
      );
    }
    const startupMs = performance.now() - spawnedAt;
    if (adb.serial !== undefined) hello.device.serial = adb.serial;
    return { client, hostPort, ready, hello, startupMs, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
