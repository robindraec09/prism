import { PrismError, isPrismError } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import { BidiError } from './bidi/connection.js';
import { CallGate, toPrismError } from './call-gate.js';
import { CdpError } from './cdp/connection.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('CallGate', () => {
  it('masks URLs in the message and details of every error it rejects with (§11 rule 9)', async () => {
    const gate = new CallGate();
    const err = await gate
      .run('element.find', undefined, 1_000, () => {
        throw new PrismError({
          code: 'element-not-found',
          message: 'Nothing matched a[href="https://shop.test/?token=abc"].',
          details: { locator: { kind: 'css', selector: 'a[href="https://shop.test/?token=abc"]' } },
        });
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'element-not-found',
      retryable: true,
      details: { locator: { selector: 'a[href="https://shop.test/?token=***"]' } },
    });
    expect((err as Error).message).not.toContain('abc');
  });

  it('runs calls one at a time, in order', async () => {
    const gate = new CallGate();
    const log: string[] = [];
    const first = deferred();
    const a = gate.run('a', undefined, 1_000, async () => {
      log.push('a start');
      await first.promise;
      log.push('a end');
    });
    const b = gate.run('b', undefined, 1_000, async () => {
      log.push('b');
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(log).toEqual(['a start']);
    first.resolve();
    await Promise.all([a, b]);
    expect(log).toEqual(['a start', 'a end', 'b']);
  });

  it('times out with a retryable timeout for stateless commands, and aborts the work', async () => {
    const gate = new CallGate();
    let aborted = false;
    const err = await gate
      .run('tree.get', { timeoutMs: 10 }, 1_000, (signal) => {
        signal.addEventListener('abort', () => (aborted = true));
        return new Promise(() => undefined);
      })
      .catch((e: unknown) => e);
    expect(isPrismError(err, 'timeout')).toBe(true);
    expect((err as PrismError).retryable).toBe(true);
    expect(aborted).toBe(true);
  });

  it('does not retry a timed-out action, whose effect may have happened', async () => {
    const gate = new CallGate();
    const err = await gate
      .run('action.tap', { timeoutMs: 5 }, 1_000, () => new Promise(() => undefined))
      .catch((e: unknown) => e);
    expect((err as PrismError).retryable).toBe(false);
  });

  it('counts the wait for an earlier call against the budget', async () => {
    const gate = new CallGate();
    const first = deferred();
    const a = gate.run('a', undefined, 1_000, () => first.promise);
    const b = gate.run('tree.get', { timeoutMs: 10 }, 1_000, async () => 'never');
    await expect(b).rejects.toMatchObject({ code: 'timeout' });
    first.resolve();
    await a;
    // The gate keeps working after a timeout.
    await expect(gate.run('c', undefined, 1_000, async () => 'ok')).resolves.toBe('ok');
  });

  it('rejects with cancelled when the caller aborts, before or during the call', async () => {
    const gate = new CallGate();
    const before = new AbortController();
    before.abort();
    await expect(
      gate.run('a', { signal: before.signal }, 1_000, async () => 'x'),
    ).rejects.toMatchObject({ code: 'cancelled' });

    const during = new AbortController();
    const call = gate.run(
      'b',
      { signal: during.signal },
      1_000,
      () => new Promise(() => undefined),
    );
    during.abort();
    await expect(call).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('on close: running and queued calls are cancelled, later calls get session-not-found', async () => {
    const gate = new CallGate();
    const running = gate.run('a', undefined, 1_000, () => new Promise(() => undefined));
    const queued = gate.run('b', undefined, 1_000, async () => 'x');
    gate.close();
    await expect(running).rejects.toMatchObject({ code: 'cancelled' });
    await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
    await expect(gate.run('c', undefined, 1_000, async () => 'x')).rejects.toMatchObject({
      code: 'session-not-found',
    });
    expect(gate.closed).toBe(true);
  });

  it('after fail(), running and later calls reject with the given error', async () => {
    const gate = new CallGate();
    const running = gate.run('a', undefined, 1_000, () => new Promise(() => undefined));
    const crash = new PrismError({ code: 'app-crashed', message: 'gone' });
    gate.fail(crash);
    await expect(running).rejects.toMatchObject({ code: 'app-crashed' });
    await expect(gate.run('b', undefined, 1_000, async () => 1)).rejects.toMatchObject({
      code: 'app-crashed',
    });
  });

  it('passes PrismErrors from the work through unchanged', async () => {
    const gate = new CallGate();
    const own = new PrismError({ code: 'stale-node', message: 'moved' });
    await expect(
      gate.run('action.tap', undefined, 1_000, async () => {
        throw own;
      }),
    ).rejects.toBe(own);
  });
});

describe('toPrismError', () => {
  it('maps a closed connection to app-crashed', () => {
    const err = toPrismError(new CdpError('Page.navigate', -1, 'connection closed'), 'navigate');
    expect(err.code).toBe('app-crashed');
    expect(err.retryable).toBe(false);
  });

  it('maps other failures to internal, keeping the cause', () => {
    const cause = new CdpError('DOM.describeNode', -32000, 'boom');
    const err = toPrismError(cause, 'element.find');
    expect(err.code).toBe('internal');
    expect(err.message).toContain('DOM.describeNode: boom');
    expect(err.cause).toBe(cause);
  });

  it('maps a closed WebDriver BiDi connection to app-crashed, and other BiDi errors to internal', () => {
    const closed = toPrismError(
      new BidiError(
        'script.evaluate',
        'connection closed',
        'WebSocket closed with code 1006',
        true,
      ),
      'screen.screenshot',
    );
    expect(closed.code).toBe('app-crashed');
    expect(closed.message).toContain('WebDriver BiDi connection (WebSocket closed with code 1006)');
    const other = toPrismError(
      new BidiError('script.evaluate', 'unknown error', 'boom'),
      'screen.screenshot',
    );
    expect(other.code).toBe('internal');
    expect(other.message).toContain('script.evaluate: unknown error: boom');
  });
});
