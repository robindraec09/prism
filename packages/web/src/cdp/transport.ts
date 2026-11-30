import type { Readable, Writable } from 'node:stream';

/**
 * A message channel to a browser: one CDP JSON message per `send`, one per `onMessage` call.
 * {@link PipeTransport} implements it over `--remote-debugging-pipe`; unit tests use a fake.
 *
 * @example
 * ```ts
 * import type { CdpTransport } from './transport.js'; // internal module
 *
 * const echo: CdpTransport = {
 *   send(message) { this.onMessage?.(message); },
 *   close() { this.onClose?.(); },
 * };
 * ```
 */
export interface CdpTransport {
  /** Sends one serialised CDP message. */
  send(message: string): void;
  /** Closes the channel. Calls `onClose` once. */
  close(): void;
  /** Set by the connection: receives one serialised CDP message. */
  onMessage?: (message: string) => void;
  /** Set by the connection: the channel closed (browser exited or `close()` was called). */
  onClose?: (reason?: Error) => void;
}

/**
 * CDP over the pipe Chromium opens with `--remote-debugging-pipe`: the browser reads
 * NUL-terminated JSON messages from file descriptor 3 and writes them to file descriptor 4.
 * No WebSocket client and no open debugging port are needed.
 *
 * @example
 * ```ts
 * import { spawn } from 'node:child_process';
 * import type { Readable, Writable } from 'node:stream';
 * import { PipeTransport } from './transport.js'; // internal module
 *
 * const child = spawn('/usr/bin/google-chrome', ['--headless=new', '--remote-debugging-pipe'], {
 *   stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
 * });
 * const transport = new PipeTransport(child.stdio[3] as Writable, child.stdio[4] as Readable);
 * ```
 */
export class PipeTransport implements CdpTransport {
  onMessage?: (message: string) => void;
  onClose?: (reason?: Error) => void;
  private readonly pending: Buffer[] = [];
  private closed = false;

  /**
   * @param toBrowser - The browser's fd 3 (we write).
   * @param fromBrowser - The browser's fd 4 (we read).
   */
  constructor(
    private readonly toBrowser: Writable,
    private readonly fromBrowser: Readable,
  ) {
    fromBrowser.on('data', (chunk: Buffer) => this.onData(chunk));
    fromBrowser.on('close', () => this.finish());
    fromBrowser.on('error', (err: Error) => this.finish(err));
    // A write after the browser died raises EPIPE here; the read side reports the close.
    toBrowser.on('error', () => undefined);
  }

  send(message: string): void {
    if (this.closed) return;
    // One write per message, so a message and its terminator never interleave with another.
    this.toBrowser.write(`${message}\0`);
  }

  close(): void {
    if (this.closed) return;
    this.toBrowser.end();
    this.fromBrowser.destroy();
    this.finish();
  }

  private onData(chunk: Buffer): void {
    let start = 0;
    let end = chunk.indexOf(0);
    while (end !== -1) {
      this.pending.push(chunk.subarray(start, end));
      const message = Buffer.concat(this.pending).toString('utf8');
      this.pending.length = 0;
      this.onMessage?.(message);
      start = end + 1;
      end = chunk.indexOf(0, start);
    }
    if (start < chunk.length) this.pending.push(chunk.subarray(start));
  }

  private finish(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(reason);
  }
}
