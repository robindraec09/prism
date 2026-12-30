import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FakeBidiError, FakeBidiTransport } from '../test-utils/fake-bidi.js';
import {
  BIDI_HANDLER_WARNING_CODE,
  BidiConnection,
  BidiError,
  CONNECTION_CLOSED,
} from './connection.js';

/** Messages recorded from Firefox 162 (see the file's `about`). */
const recorded = JSON.parse(
  readFileSync(new URL('../fixtures/firefox-162.bidi.json', import.meta.url), 'utf8'),
) as Record<string, Record<string, unknown>>;

describe('BidiConnection', () => {
  it('numbers commands from 1 and correlates answers by id, in any order', async () => {
    const transport = new FakeBidiTransport({
      'session.status': async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { ready: false, message: 'busy' };
      },
      'browsingContext.getTree': () => ({ contexts: [] }),
    });
    const bidi = new BidiConnection(transport);
    const [status, tree] = await Promise.all([
      bidi.send<{ ready: boolean }>('session.status'),
      bidi.send<{ contexts: unknown[] }>('browsingContext.getTree', { maxDepth: 0 }),
    ]);
    expect(status.ready).toBe(false);
    expect(tree.contexts).toEqual([]);
    expect(transport.sent).toEqual([
      { id: 1, method: 'session.status', params: {} },
      { id: 2, method: 'browsingContext.getTree', params: { maxDepth: 0 } },
    ]);
  });

  it('resolves recorded Firefox success answers with their result', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('session.new');
    const bidi = new BidiConnection(transport);
    const answer = bidi.send<{ capabilities: { browserVersion: string } }>('session.new', {
      capabilities: {},
    });
    transport.raw(recorded['sessionNew']);
    expect((await answer).capabilities.browserVersion).toBe('162.0.2');
  });

  it('rejects with BidiError on a recorded error answer, keeping the method, code and message', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('browsingContext.navigate');
    const bidi = new BidiConnection(transport);
    const pending = bidi.send('browsingContext.navigate', { url: 'not a url' });
    transport.raw({ ...recorded['navigateMalformed'], id: 1 });
    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BidiError);
    expect(err).toMatchObject({
      method: 'browsingContext.navigate',
      error: 'invalid argument',
      disconnected: false,
    });
    expect((err as BidiError).detail).toContain('NS_ERROR_MALFORMED_URI');
    expect((err as Error).message).toMatch(/^browsingContext\.navigate: invalid argument: /);
  });

  it('reports a handler error from the fake browser the same way', async () => {
    const bidi = new BidiConnection(
      new FakeBidiTransport({
        'storage.setCookie': () => {
          throw new FakeBidiError('unable to set cookie', 'Invalid cookie');
        },
      }),
    );
    await expect(bidi.send('storage.setCookie', {})).rejects.toMatchObject({
      error: 'unable to set cookie',
      detail: 'Invalid cookie',
    });
  });

  it('routes events to their listeners until off()', () => {
    const transport = new FakeBidiTransport();
    const bidi = new BidiConnection(transport);
    const seen: unknown[] = [];
    const off = bidi.on('network.responseStarted', (params) => seen.push(params['context']));
    transport.raw(recorded['responseStartedNoContent']);
    transport.emit('browsingContext.load', { context: 'other' });
    off();
    transport.raw(recorded['responseStartedNoContent']);
    expect(seen).toEqual(['4a0e6a59-07fb-4c95-b9be-0fa7ffcfdbc3']);
  });

  it('keeps dispatching when an event handler throws, and reports it as a warning', async () => {
    const transport = new FakeBidiTransport({ 'session.status': () => ({ ready: true }) });
    const bidi = new BidiConnection(transport);
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      if ((warning as NodeJS.ErrnoException).code === BIDI_HANDLER_WARNING_CODE) {
        warnings.push(warning);
      }
    };
    process.on('warning', onWarning);
    try {
      const seen: unknown[] = [];
      bidi.on('browsingContext.load', () => {
        throw new Error('handler bug');
      });
      bidi.on('browsingContext.load', (params) => seen.push(params['context']));
      expect(() => transport.emit('browsingContext.load', { context: 'a' })).not.toThrow();
      expect(seen).toEqual(['a']);
      // Commands still work after the throw.
      await expect(bidi.send('session.status')).resolves.toEqual({ ready: true });
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings.map((w) => w.message)).toEqual([
        'A WebDriver BiDi browsingContext.load event handler threw: handler bug',
      ]);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('ignores messages it cannot parse or correlate', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('session.status');
    const bidi = new BidiConnection(transport);
    const pending = bidi.send('session.status');
    transport.raw('not json');
    transport.raw('[1, 2]');
    // An error without an id (a command the browser could not parse) belongs to no command.
    transport.raw({ type: 'error', id: null, error: 'invalid argument', message: 'bad' });
    transport.raw({ type: 'success', id: 99, result: {} });
    transport.raw({ type: 'event', params: {} });
    transport.raw({ type: 'success', id: 1, result: { ready: true } });
    expect(await pending).toEqual({ ready: true });
  });

  it('rejects every pending command when the transport closes, and later sends at once', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('browsingContext.navigate');
    const bidi = new BidiConnection(transport);
    const closes: (Error | undefined)[] = [];
    bidi.onClose((reason) => closes.push(reason));
    const pending = bidi.send('browsingContext.navigate', {});
    transport.crash(new Error('WebSocket closed with code 1006'));
    const err = await pending.catch((e: unknown) => e);
    expect(err).toMatchObject({ error: CONNECTION_CLOSED, disconnected: true });
    expect((err as Error).message).toContain('code 1006');
    expect(bidi.closed).toBe(true);
    expect(closes).toHaveLength(1);
    await expect(bidi.send('session.status')).rejects.toMatchObject({ disconnected: true });
    // A listener added after the close is called at once.
    let late = false;
    bidi.onClose(() => {
      late = true;
    });
    expect(late).toBe(true);
  });

  it('rejects with the signal reason when aborted, and ignores the late answer', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('browsingContext.navigate');
    const bidi = new BidiConnection(transport);
    const controller = new AbortController();
    const pending = bidi.send('browsingContext.navigate', {}, { signal: controller.signal });
    controller.abort(new Error('gave up'));
    await expect(pending).rejects.toThrow('gave up');
    transport.raw({ type: 'success', id: 1, result: {} });
    await expect(bidi.send('session.status', {}, { signal: controller.signal })).rejects.toThrow(
      'gave up',
    );
    expect(transport.sent).toHaveLength(1);
  });

  it('close() closes the transport once and rejects pending commands', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('session.end');
    const bidi = new BidiConnection(transport);
    const pending = bidi.send('session.end');
    bidi.close();
    bidi.close();
    expect(transport.closed).toBe(true);
    await expect(pending).rejects.toMatchObject({ disconnected: true });
  });
});
