import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { PipeTransport } from './transport.js';

function setup() {
  const toBrowser = new PassThrough();
  const fromBrowser = new PassThrough();
  const transport = new PipeTransport(toBrowser, fromBrowser);
  const received: string[] = [];
  transport.onMessage = (m) => received.push(m);
  return { toBrowser, fromBrowser, transport, received };
}

describe('PipeTransport', () => {
  it('writes each message NUL-terminated', () => {
    const { toBrowser, transport } = setup();
    transport.send('{"id":1}');
    transport.send('{"id":2}');
    expect(toBrowser.read()?.toString()).toBe('{"id":1}\0{"id":2}\0');
  });

  it('splits incoming data on NUL, across and within chunks', async () => {
    const { fromBrowser, received } = setup();
    fromBrowser.write('{"id":1}\0{"id"');
    fromBrowser.write(':2}\0');
    fromBrowser.write(Buffer.from('{"t":"é"}\0', 'utf8'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual(['{"id":1}', '{"id":2}', '{"t":"é"}']);
  });

  it('keeps multi-byte characters split across chunks intact', async () => {
    const { fromBrowser, received } = setup();
    const bytes = Buffer.from('{"t":"é"}\0', 'utf8');
    fromBrowser.write(bytes.subarray(0, 7));
    fromBrowser.write(bytes.subarray(7));
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual(['{"t":"é"}']);
  });

  it('reports close once, when the browser side ends', async () => {
    const { fromBrowser, transport } = setup();
    const closes: unknown[] = [];
    transport.onClose = (reason) => closes.push(reason);
    fromBrowser.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    transport.close();
    expect(closes).toEqual([undefined]);
  });

  it('drops sends after close', () => {
    const { toBrowser, transport } = setup();
    transport.close();
    transport.send('{"id":1}');
    expect(toBrowser.read()).toBeNull();
  });
});
