import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { RunnerClient } from './client.js';
import type { HelloResult } from './protocol.js';
import { Simctl } from './simctl.js';
import {
  maskSecrets,
  parseFailedLine,
  parseReadyLine,
  runnerEnv,
  RUNNER_APP_ID,
  testWithoutBuildingArgs,
  type ReadyLine,
} from './xcodebuild.js';

/**
 * Generates a per-launch runner token: 32 random bytes, base64url (protocol.md §11 rule 2).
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
 * Asks the OS for a free loopback port. Each simulator gets its own (protocol.md §4.4, EMU-4).
 * Another process can take the port before the runner binds it; the launch then fails with the
 * runner's `PRISM_AGENT_FAILED bind …` line.
 *
 * @example
 * ```ts
 * const port = await freePort();
 * ```
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export interface LaunchRunnerOptions {
  /** `packages/ios-runner` (with the generated Xcode project and a `build-for-testing` build). */
  projectDir: string;
  derivedDataPath?: string;
  /** Booted simulator. */
  udid: string;
  /** Defaults to a free port. */
  port?: number;
  /** Private XCTest API (default on); see {@link runnerEnv}. */
  privateApi?: boolean;
  /** Spike setting, see {@link runnerEnv}. */
  tapHoldMs?: number;
  /** Until `/version` answers. Default 300 s (the first launch installs the runner). */
  readyTimeoutMs?: number;
  /** `timeoutMs` of the client's commands (default 10 s). */
  commandTimeoutMs?: number;
  /** Every xcodebuild output line, token masked. */
  onLine?: (line: string) => void;
  /** Injected in tests. */
  spawnProcess?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  simctl?: Pick<Simctl, 'terminate'>;
}

export interface RunningRunner {
  client: RunnerClient;
  hello: HelloResult;
  port: number;
  /** From spawning xcodebuild to the `hello` answer. */
  startupMs: number;
  /** The ready line, if xcodebuild relayed it before `/version` answered. */
  ready: ReadyLine | undefined;
  /** Ends the session, stops xcodebuild and terminates the runner app. */
  stop(): Promise<void>;
}

/**
 * Starts the runner with `xcodebuild test-without-building` (protocol.md §4.4), waits until it
 * answers, and runs `hello`. Readiness is the first `GET /version` that answers, because
 * xcodebuild does not always relay the runner's stdout promptly; the ready line, when seen, is
 * checked against `hello`.
 *
 * @example
 * ```ts
 * const runner = await launchRunner({ projectDir: 'packages/ios-runner', udid });
 * await runner.client.sessionStart({ app: { id: FIXTURE_APP_ID } });
 * await runner.stop();
 * ```
 */
export async function launchRunner(o: LaunchRunnerOptions): Promise<RunningRunner> {
  const token = generateToken();
  const port = o.port ?? (await freePort());
  const env = runnerEnv({
    port,
    token,
    ...(o.privateApi !== undefined ? { privateApi: o.privateApi } : {}),
    ...(o.tapHoldMs !== undefined ? { tapHoldMs: o.tapHoldMs } : {}),
  });
  const args = testWithoutBuildingArgs({
    projectDir: o.projectDir,
    udid: o.udid,
    ...(o.derivedDataPath ? { derivedDataPath: o.derivedDataPath } : {}),
  });
  const started = performance.now();
  const child = o.spawnProcess
    ? o.spawnProcess(args, env)
    : spawn('xcodebuild', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });

  let ready: ReadyLine | undefined;
  let failed: string | undefined;
  let exited: number | null | undefined;
  const tail: string[] = [];
  const onText = (() => {
    let carry = '';
    return (chunk: Buffer | string): void => {
      carry += chunk.toString();
      let nl: number;
      while ((nl = carry.indexOf('\n')) >= 0) {
        const line = maskSecrets(carry.slice(0, nl).replace(/\r$/, ''), [token]);
        carry = carry.slice(nl + 1);
        tail.push(line);
        if (tail.length > 60) tail.shift();
        o.onLine?.(line);
        ready ??= parseReadyLine(line);
        failed ??= parseFailedLine(line);
      }
    };
  })();
  child.stdout?.on('data', onText);
  child.stderr?.on('data', onText);
  child.on('exit', (code) => {
    exited = code;
  });

  const client = new RunnerClient({
    port,
    token,
    ...(o.commandTimeoutMs !== undefined ? { defaultTimeoutMs: o.commandTimeoutMs } : {}),
  });
  const stop = async (): Promise<void> => {
    try {
      await client.sessionStop();
    } catch {
      // The runner may already be gone.
    }
    client.close();
    if (exited === undefined) {
      const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGINT');
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      await gone;
      clearTimeout(timer);
    }
    await (o.simctl ?? new Simctl()).terminate(o.udid, RUNNER_APP_ID);
  };

  const deadline = started + (o.readyTimeoutMs ?? 300_000);
  try {
    for (;;) {
      if (failed !== undefined) throw new Error(`Runner failed to start: ${failed}`);
      if (exited !== undefined) {
        throw new Error(`xcodebuild exited (code ${String(exited)}) before the runner answered`);
      }
      if (performance.now() > deadline) {
        throw new Error(
          `Runner did not answer GET /version within ${o.readyTimeoutMs ?? 300_000} ms`,
        );
      }
      try {
        await client.version(1_000);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    const hello = await client.hello();
    if (ready && ready.instanceId !== hello.agent.instanceId) {
      throw new Error(
        `Ready line instance ${ready.instanceId} does not match hello ${hello.agent.instanceId}: another runner answers on port ${port}`,
      );
    }
    hello.device.udid = o.udid;
    return { client, hello, port, startupMs: performance.now() - started, ready, stop };
  } catch (e) {
    await stop();
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(`${message}. Last xcodebuild output:\n${tail.join('\n')}`);
  }
}
