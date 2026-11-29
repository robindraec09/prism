/**
 * Integration tests against a real Chromium-family browser (WEB-1). They use the browser that
 * `findChromium()` finds ($PRISM_CHROMIUM_PATH, else a standard install location) and are
 * skipped, with a message, only when there is none.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { isPrismError, type DriverSession, type NodeRef, type UiNode } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { chromium } from './driver.js';
import { imageSize } from './image.js';
import { findChromium } from './launcher.js';
import type { ChromiumSession } from './session.js';

const browserPath = findChromium().path;
if (browserPath === undefined) {
  console.warn(
    '[@prismtest/web] Skipping Chromium integration tests: no Chrome, Chromium or Edge found. ' +
      'Install one or set PRISM_CHROMIUM_PATH.',
  );
}
/**
 * Processes of a process group that are still running (POSIX). Zombies do not count: in
 * containers whose PID 1 does not reap orphans, exited renderers stay as zombies.
 */
function liveProcessesInGroup(pgid: number): string[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, group, stat]) => group === String(pgid) && stat !== undefined && !stat.startsWith('Z'),
    )
    .map(([pid]) => pid ?? '');
}

const canRunHeaded =
  process.platform !== 'linux' || Boolean(process.env['DISPLAY'] ?? process.env['WAYLAND_DISPLAY']);

const PAGE = `<!doctype html>
<html><head><title>Prism test page</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  #overlay { position: fixed; inset: 0; background: rgba(0,0,0,.3); display: none; }
  .far { display: block; margin-top: 2000px; }
</style></head>
<body>
  <h1>Checkout</h1>
  <label for="name">Name</label>
  <input id="name" data-testid="name" placeholder="Your name">
  <input id="secret" type="password" aria-label="Secret">
  <button data-testid="pay" onclick="document.getElementById('out').textContent = 'Paid by ' + document.getElementById('name').value">Pay <span class="icon">now</span></button>
  <button data-testid="off" disabled>Disabled</button>
  <button data-testid="cover" onclick="document.getElementById('overlay').style.display = 'block'">Show overlay</button>
  <p id="out" data-testid="out">Not paid</p>
  <ul id="list"><li data-testid="row">Order 1</li></ul>
  <button data-testid="rename" onclick="document.querySelector('[data-testid=row]').textContent = 'Order 2'">Rename</button>
  <button data-testid="remove" onclick="document.querySelector('[data-testid=row]').remove()">Remove</button>
  <div id="overlay" data-testid="overlay"></div>
  <button class="far" data-testid="far">Far away</button>
</body></html>`;

describe.skipIf(browserPath === undefined)('Chromium over CDP (real browser)', () => {
  let server: Server;
  let url: string;
  let session: DriverSession;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    session = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    await new Promise((resolve) => server?.close(resolve));
  });

  async function fresh(): Promise<void> {
    await session.navigate?.(url);
  }

  async function ref(testId: string): Promise<{ ref: NodeRef; node: UiNode }> {
    const found = await session.find?.({ kind: 'testId', value: testId });
    const node = found?.matches[0]?.node;
    if (found === undefined || node === undefined) throw new Error(`no node with testId ${testId}`);
    return {
      ref: { snapshotId: found.snapshotId, nodeId: node.id },
      node: { ...node, children: [] },
    };
  }

  async function textOf(testId: string): Promise<string | null> {
    return (await ref(testId)).node.text;
  }

  const allChecks = {
    visible: true,
    enabled: true,
    onScreen: true,
    unobscured: true,
    stableMs: 50,
  };

  it('launches headless and describes the browser', () => {
    expect(session.info.platform).toBe('web');
    expect(session.info.id).toMatch(/^[a-z2-7]{8}\.sess-1$/);
    expect(session.info.device).toMatchObject({
      platform: 'web',
      model: 'desktop',
      emulator: false,
      screen: { width: 1280, height: 720, scale: 1, rotation: 0, orientation: 'landscape' },
      browser: { name: 'chromium' },
    });
    expect(session.info.device.browser?.version).toMatch(/^\d+\./);
  });

  it('navigates and captures a normalised tree', async () => {
    await fresh();
    const snapshot = await session.tree();
    expect(snapshot.root).toMatchObject({ role: 'document', name: 'Prism test page' });
    expect(snapshot.root.context).toMatch(/^web:[0-9A-F]+$/);
    const all = (n: UiNode): UiNode[] => [n, ...n.children.flatMap(all)];
    const nodes = all(snapshot.root);
    expect(nodes.find((n) => n.testId === 'pay')).toMatchObject({
      role: 'button',
      name: 'Pay now',
      text: 'Pay now',
      visible: true,
      onScreen: true,
      enabled: true,
    });
    expect(nodes.find((n) => n.testId === 'name')).toMatchObject({
      role: 'textbox',
      name: 'Name',
      hint: 'Your name',
    });
    expect(nodes.find((n) => n.testId === 'off')?.enabled).toBe(false);
    expect(nodes.find((n) => n.testId === 'far')).toMatchObject({ visible: true, onScreen: false });
    expect(nodes.find((n) => n.testId === 'overlay')?.visible).toBe(false);
    expect(nodes.find((n) => n.nativeType === 'h1')).toMatchObject({ role: 'heading', level: 1 });
  });

  it('finds with css, xpath and testId', async () => {
    await fresh();
    const css = await session.find?.({ kind: 'css', selector: 'button' });
    expect(css?.total).toBe(6);
    expect(css?.matches.map((m) => m.node.testId)).toEqual([
      'pay',
      'off',
      'cover',
      'rename',
      'remove',
      'far',
    ]);
    const xpath = await session.find?.(
      { kind: 'xpath', expr: '//li[contains(., "Order")]' },
      { ancestors: true },
    );
    expect(xpath?.matches[0]?.node.testId).toBe('row');
    expect(xpath?.matches[0]?.ancestors?.map((a) => a.nativeType)).toEqual([
      '#document',
      'html',
      'body',
      'ul',
    ]);
    const filtered = await session.find?.({
      kind: 'css',
      selector: 'button',
      filter: { enabled: false },
    });
    expect(filtered?.matches.map((m) => m.node.testId)).toEqual(['off']);
    await expect(session.find?.({ kind: 'css', selector: '##' })).rejects.toMatchObject({
      code: 'invalid-request',
    });
    await expect(session.find?.({ kind: 'role', role: 'button' })).rejects.toMatchObject({
      code: 'unsupported',
    });
  });

  it('types and clicks with Input.dispatch*, and the page reacts', async () => {
    await fresh();
    const name = await ref('name');
    const typed = await session.type?.({ node: name.ref }, 'Ada', { checks: allChecks });
    expect(typed?.method).toBe('keys');
    await session.type?.(undefined, ' Lovelace');
    expect((await ref('name')).node.value).toBe('Ada Lovelace');

    const pay = await ref('pay');
    const tapped = await session.tap({ node: pay.ref }, { checks: allChecks });
    const { x, y, width, height } = pay.node.bounds;
    expect(tapped.at.x).toBeCloseTo(x + width / 2, 0);
    expect(tapped.at.y).toBeCloseTo(y + height / 2, 0);
    expect(await textOf('out')).toBe('Paid by Ada Lovelace');

    const again = await ref('name');
    await session.type?.({ node: again.ref }, 'Grace', { mode: 'replace' });
    expect((await ref('name')).node.value).toBe('Grace');
  });

  it('never reports a password value', async () => {
    await fresh();
    const found = await session.find?.({ kind: 'css', selector: '#secret' });
    const secretRef = {
      snapshotId: found?.snapshotId ?? '',
      nodeId: found?.matches[0]?.node.id ?? '',
    };
    await session.type?.({ node: secretRef }, 'hunter2', { secret: true });
    const snapshot = await session.tree({ include: { raw: true } });
    expect(JSON.stringify(snapshot)).not.toContain('hunter2');
  });

  it('clicks a locator target in one call and returns the match', async () => {
    await fresh();
    const result = await session.tap({
      locator: { kind: 'css', selector: 'button[data-testid=pay] .icon' },
    });
    expect(result.match?.node.nativeType).toBe('span');
    expect(result.actedOn).toMatchObject({ role: 'button', nativeType: 'button' });
    expect(await textOf('out')).toBe('Paid by');
  });

  it('refuses disabled, off-screen and covered targets with the right reason', async () => {
    await fresh();
    const off = await ref('off');
    const disabled = await session
      .tap({ node: off.ref }, { checks: allChecks })
      .catch((e: unknown) => e);
    expect(disabled).toMatchObject({ code: 'not-interactable', reason: 'disabled' });

    const far = await ref('far');
    const offScreen = await session
      .tap({ node: far.ref }, { checks: allChecks })
      .catch((e: unknown) => e);
    expect(offScreen).toMatchObject({ code: 'not-interactable', reason: 'off-screen' });

    await session.tap({ locator: { kind: 'testId', value: 'cover' } });
    const pay = await ref('pay');
    const covered = await session
      .tap({ node: pay.ref }, { checks: allChecks })
      .catch((e: unknown) => e);
    expect(covered).toMatchObject({ code: 'not-interactable', reason: 'obscured' });
    expect((covered as Error).message).toContain('div#overlay');
    expect(await textOf('out')).toBe('Not paid');
  });

  it('detects stale nodes after the page changes (§7.2)', async () => {
    await fresh();
    const row = await ref('row');
    await session.tap({ locator: { kind: 'testId', value: 'rename' } });
    const changed = await session.tap({ node: row.ref }).catch((e: unknown) => e);
    expect(changed).toMatchObject({
      code: 'stale-node',
      details: { expected: { text: 'Order 1' }, actual: { text: 'Order 2' } },
    });
    const renamed = await ref('row');
    await session.tap({ locator: { kind: 'testId', value: 'remove' } });
    const gone = await session.tap({ node: renamed.ref }).catch((e: unknown) => e);
    expect(isPrismError(gone, 'stale-node')).toBe(true);
  });

  it('settles before acting and reports the idle signal', async () => {
    await fresh();
    const pay = await ref('pay');
    const result = await session.tap(
      { node: pay.ref },
      { settle: { maxWaitMs: 500, quietMs: 30 } },
    );
    expect(result.idle?.settled).toBe(true);
    const idle = await session.waitForIdle?.({ maxWaitMs: 500, quietMs: 20 });
    expect(idle?.settled).toBe(true);
  });

  it('takes PNG and JPEG screenshots of the viewport or a region', async () => {
    await fresh();
    const png = await session.screenshot();
    expect(png).toMatchObject({ format: 'png', width: 1280, height: 720, scale: 1, rotation: 0 });
    expect(imageSize(png.data)).toEqual({ width: 1280, height: 720 });
    const jpeg = await session.screenshot({
      format: 'jpeg',
      quality: 50,
      region: { x: 0, y: 0, width: 200, height: 100 },
    });
    expect(jpeg).toMatchObject({
      format: 'jpeg',
      width: 200,
      height: 100,
      region: { x: 0, y: 0, width: 200, height: 100 },
    });
    expect(jpeg.data[0]).toBe(0xff);
  });

  it('serialises concurrent calls on one session', async () => {
    await fresh();
    const results = await Promise.all([session.tree(), session.screenshot(), session.tree()]);
    expect(results.map((r) => ('snapshotId' in r ? 'tree' : 'shot'))).toEqual([
      'tree',
      'shot',
      'tree',
    ]);
  });

  it('honours device scale factor and viewport options', async () => {
    const hiDpi = await chromium.launch({
      headless: true,
      viewport: { width: 400, height: 300 },
      deviceScaleFactor: 2,
    });
    try {
      await hiDpi.navigate?.(url);
      expect(hiDpi.info.device.screen).toMatchObject({
        width: 400,
        height: 300,
        scale: 2,
        orientation: 'landscape',
      });
      const shot = await hiDpi.screenshot();
      expect(shot).toMatchObject({ width: 800, height: 600, scale: 2 });
      const tree = await hiDpi.tree();
      expect(tree.screen).toMatchObject({ width: 400, height: 300, scale: 2 });
    } finally {
      await hiDpi.close();
    }
  }, 60_000);

  it('closes cleanly: no browser process and no profile left, later calls fail', async () => {
    const short = (await chromium.launch({ headless: true })) as ChromiumSession;
    const proc = short.browserProcess;
    expect(proc?.pid).toBeGreaterThan(0);
    expect(existsSync(proc?.userDataDir ?? '')).toBe(true);
    await short.close();
    await short.close();
    expect(existsSync(proc?.userDataDir ?? '')).toBe(false);
    expect(() => process.kill(proc?.pid ?? -1, 0)).toThrow();
    if (process.platform !== 'win32') expect(liveProcessesInGroup(proc?.pid ?? -1)).toEqual([]);
    await expect(short.tree()).rejects.toMatchObject({ code: 'session-not-found' });
  }, 60_000);

  it.skipIf(!canRunHeaded)(
    'launches headed too',
    async () => {
      const headed = await chromium.launch({ headless: false });
      try {
        await headed.navigate?.(url);
        expect((await headed.find?.({ kind: 'testId', value: 'pay' }))?.total).toBe(1);
        expect((await headed.screenshot()).width).toBe(1280);
      } finally {
        await headed.close();
      }
    },
    60_000,
  );

  it('fails fast with a clear error when the executable does not exist', async () => {
    const err = await chromium
      .launch({ executablePath: '/nonexistent/chrome' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'app-not-running' });
    expect((err as Error).message).toContain('/nonexistent/chrome');
  });
});
