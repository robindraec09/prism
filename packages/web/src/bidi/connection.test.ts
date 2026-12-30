import { describe, expect, it } from 'vitest';

import { FakeBidiError, FakeBidiTransport } from '../test-utils/fake-bidi.js';
import { BidiConnection, BidiError } from './connection.js';

describe('BidiConnection', () => {
  it('numbers commands from 1 and correlates answers by id, even out of order', async () => {
    const transport = new FakeBidiTransport({
      'session.status': async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { ready: true, message: '' };
      },
      'browsingContext.getTree': () => ({ contexts: [] }),
    });
    const bidi = new BidiConnection(transport);
    const [status, tree] = await Promise.all([
      bidi.send<{ ready: boolean }>('session.status'),
      bidi.send<{ contexts: unknown[] }>('browsingContext.getTree'),
    ]);
    expect(status.ready).toBe(true);
    expect(tree.contexts).toEqual([]);
    expect(transport.sent.map((c) => [c.id, c.method])).toEqual([
      [1, 'session.status'],
      [2, 'browsingContext.getTree'],
    ]);
  });

  it('sends the method and params as one JSON message', async () => {
    const transport = new FakeBidiTransport();
    const bidi = new BidiConnection(transport);
    await bidi.send('browsingContext.navigate', { context: 'C1', url: 'about:blank' });
    expect(transport.sent[0]).toEqual({
      id: 1,
      method: 'browsingContext.navigate',
      params: { context: 'C1', url: 'about:blank' },
    });
  });

  it('rejects with BidiError on an error answer, keeping the method, error code and message', async () => {
    const transport = new FakeBidiTransport({
      'browsingContext.navigate': () => {
        throw new FakeBidiError('invalid argument', 'Expected "url" to be a valid URL');
      },
    });
    const bidi = new BidiConnection(transport);
    const err = await bidi.send('browsingContext.navigate').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BidiError);
    expect(err).toMatchObject({
      method: 'browsingContext.navigate',
      error: 'invalid argument',
      detail: 'Expected "url" to be a valid URL',
      closed: false,
    });
    expect((err as Error).message).toBe(
      'browsingContext.navigate: invalid argument: Expected "url" to be a valid URL',
    );
  });

  it('routes events to listeners by method, and stops after off()', () => {
    const transport = new FakeBidiTransport();
    const bidi = new BidiConnection(transport);
    const seen: unknown[] = [];
    const off = bidi.on('browsingContext.contextDestroyed', (params) => seen.push(params));
    transport.emit('browsingContext.contextDestroyed', { context: 'C1' });
    transport.emit('browsingContext.load', { context: 'C1' });
    off();
    transport.emit('browsingContext.contextDestroyed', { context: 'C2' });
    expect(seen).toEqual([{ context: 'C1' }]);
  });

  it('does not take an event for an answer, nor an answer for an event', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('session.status');
    const bidi = new BidiConnection(transport);
    const events: unknown[] = [];
    bidi.on('log.entryAdded', (params) => events.push(params));
    let settled = false;
    const pending = bidi.send('session.status').then(() => (settled = true));
    // An event carrying an id field, and an answer of an unknown id.
    transport.onMessage?.(
      JSON.stringify({ type: 'event', id: 1, method: 'log.entryAdded', params: { n: 1 } }),
    );
    transport.onMessage?.(JSON.stringify({ type: 'success', id: 99, result: {} }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(events).toEqual([{ n: 1 }]);
    const command = transport.sent[0];
    if (command !== undefined) await transport.answer(command);
    await pending;
    expect(settled).toBe(true);
  });

  it('drops error answers whose id is null (an unreadable message) without failing others', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('session.status');
    const bidi = new BidiConnection(transport);
    const pending = bidi.send('session.status', {}, { signal: AbortSignal.timeout(50) });
    transport.onMessage?.(
      JSON.stringify({ type: 'error', id: null, error: 'invalid argument', message: 'bad JSON' }),
    );
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('rejects pending and later commands when the transport closes, with the reason', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('script.evaluate');
    const bidi = new BidiConnection(transport);
    const closed: unknown[] = [];
    bidi.onClose((reason) => closed.push(reason?.message));
    const pending = bidi.send('script.evaluate').catch((e: unknown) => e);
    transport.crash(new Error('WebSocket closed with code 1006'));
    expect(await pending).toMatchObject({
      method: 'script.evaluate',
      error: 'connection closed',
      closed: true,
      detail: 'WebSocket closed with code 1006',
    });
    expect(await bidi.send('session.status').catch((e: unknown) => e)).toMatchObject({
      closed: true,
    });
    expect(bidi.closed).toBe(true);
    expect(closed).toEqual(['WebSocket closed with code 1006']);
    // A listener added after the close is called at once.
    const late: unknown[] = [];
    bidi.onClose(() => late.push('late'));
    expect(late).toEqual(['late']);
  });

  it('close() closes the transport and rejects what is pending', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('browser.close');
    const bidi = new BidiConnection(transport);
    const pending = bidi.send('browser.close').catch((e: unknown) => e);
    bidi.close();
    expect(transport.closed).toBe(true);
    expect(await pending).toMatchObject({ closed: true, detail: '' });
  });

  it('rejects a pending command with the abort reason and ignores its late answer', async () => {
    const transport = new FakeBidiTransport();
    transport.held.add('script.evaluate');
    const bidi = new BidiConnection(transport);
    const controller = new AbortController();
    const pending = bidi.send('script.evaluate', {}, { signal: controller.signal });
    controller.abort(new Error('budget spent'));
    await expect(pending).rejects.toThrow('budget spent');
    const late = transport.sent[0];
    if (late !== undefined) await transport.answer(late);
    // Nothing is sent for an already aborted signal.
    await expect(bidi.send('session.status', {}, { signal: controller.signal })).rejects.toThrow(
      'budget spent',
    );
    expect(transport.methods()).toEqual(['script.evaluate']);
  });

  it('ignores messages that are not JSON objects', async () => {
    const transport = new FakeBidiTransport();
    const bidi = new BidiConnection(transport);
    transport.onMessage?.('not json');
    transport.onMessage?.('null');
    transport.onMessage?.('42');
    await expect(bidi.send('session.status')).resolves.toEqual({});
  });
});
