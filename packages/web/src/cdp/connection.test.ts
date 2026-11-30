import { describe, expect, it } from 'vitest';

import { FakeCdpError, FakeTransport } from '../test-utils/fake-cdp.js';
import { CdpConnection, CdpError } from './connection.js';

describe('CdpConnection', () => {
  it('correlates responses with commands by id, even out of order', async () => {
    const transport = new FakeTransport({
      'Browser.getVersion': async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { product: 'Chrome/1' };
      },
      'Target.getTargets': () => ({ targetInfos: [] }),
    });
    const cdp = new CdpConnection(transport);
    const [version, targets] = await Promise.all([
      cdp.send<{ product: string }>('Browser.getVersion'),
      cdp.send<{ targetInfos: unknown[] }>('Target.getTargets'),
    ]);
    expect(version.product).toBe('Chrome/1');
    expect(targets.targetInfos).toEqual([]);
    expect(transport.sent.map((c) => c.id)).toEqual([1, 2]);
  });

  it('sends params and the flat-mode session id', async () => {
    const transport = new FakeTransport();
    const cdp = new CdpConnection(transport);
    await cdp.send('Page.navigate', { url: 'about:blank' }, { sessionId: 'S1' });
    expect(transport.sent[0]).toEqual({
      id: 1,
      method: 'Page.navigate',
      params: { url: 'about:blank' },
      sessionId: 'S1',
    });
  });

  it('rejects with CdpError on an error response, keeping method and code', async () => {
    const transport = new FakeTransport({
      'DOM.resolveNode': () => {
        throw new FakeCdpError(-32000, 'No node with given id found');
      },
    });
    const cdp = new CdpConnection(transport);
    const err = await cdp.send('DOM.resolveNode').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CdpError);
    expect(err).toMatchObject({ method: 'DOM.resolveNode', code: -32000 });
    expect((err as Error).message).toBe('DOM.resolveNode: No node with given id found');
  });

  it('routes events to listeners with their session id, and stops after off()', () => {
    const transport = new FakeTransport();
    const cdp = new CdpConnection(transport);
    const seen: unknown[] = [];
    const off = cdp.on('Page.lifecycleEvent', (params, sessionId) =>
      seen.push([params, sessionId]),
    );
    transport.emit('Page.lifecycleEvent', { name: 'load' }, 'S1');
    transport.emit('Page.frameNavigated', { frame: {} });
    off();
    transport.emit('Page.lifecycleEvent', { name: 'load' }, 'S1');
    expect(seen).toEqual([[{ name: 'load' }, 'S1']]);
  });

  it('rejects pending and later commands when the transport closes', async () => {
    const transport = new FakeTransport();
    transport.held.add('Runtime.evaluate');
    const cdp = new CdpConnection(transport);
    const closed: unknown[] = [];
    cdp.onClose(() => closed.push('closed'));
    const pending = cdp.send('Runtime.evaluate').catch((e: unknown) => e);
    transport.crash();
    expect(await pending).toMatchObject({ code: -1, method: 'Runtime.evaluate' });
    expect(await cdp.send('Page.enable').catch((e: unknown) => e)).toMatchObject({ code: -1 });
    expect(cdp.closed).toBe(true);
    expect(closed).toEqual(['closed']);
  });

  it('rejects a pending command with the abort reason', async () => {
    const transport = new FakeTransport();
    transport.held.add('Runtime.evaluate');
    const cdp = new CdpConnection(transport);
    const controller = new AbortController();
    const pending = cdp.send('Runtime.evaluate', {}, { signal: controller.signal });
    controller.abort(new Error('budget spent'));
    await expect(pending).rejects.toThrow('budget spent');
    // The late answer is ignored.
    const late = transport.sent[0];
    if (late !== undefined) await transport.answer(late);
  });

  it('ignores messages that are not JSON', async () => {
    const transport = new FakeTransport();
    const cdp = new CdpConnection(transport);
    transport.onMessage?.('not json');
    await expect(cdp.send('Browser.getVersion')).resolves.toEqual({});
  });
});
