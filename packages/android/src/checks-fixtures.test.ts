import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AgentError,
  buildRequest,
  parseResponse,
  type ActionResult,
  type CommandRequest,
} from './protocol.js';

/**
 * Node-target and checks exchanges recorded from the Kotlin agent's Dispatcher (P1-27). The agent's
 * `ChecksFixturesTest` replays every request and expects exactly these responses, so a change on
 * either side breaks one of the two suites.
 */
interface ChecksFixture {
  description: string;
  screen: string;
  change: string;
  request: CommandRequest;
  response: unknown;
}

const dir = new URL('./fixtures/checks/', import.meta.url);
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => ({
    file: f,
    ...(JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as ChecksFixture),
  }));

const schema = JSON.parse(
  readFileSync(new URL('../../../docs/design/protocol.schema.json', import.meta.url), 'utf8'),
) as { $defs: Record<string, { enum?: string[] }> };
const knownCodes = new Set(schema.$defs['KnownErrorCode']?.enum ?? []);
const knownReasons = new Set(schema.$defs['KnownNotInteractableReason']?.enum ?? []);

/** `retryable` per protocol.md §6.3 for the outcomes a node-target tap can have. */
const RETRYABLE: Record<string, boolean> = {
  'stale-node': true,
  'stale-snapshot': true,
  'not-interactable': true,
  'invalid-request': false,
};

describe('checks fixtures (action.tap with node targets, protocol.md §7.2, §9.2)', () => {
  it('has fixtures', () => {
    expect(fixtures.length).toBeGreaterThan(0);
    expect(knownCodes.size).toBeGreaterThan(0);
    expect(knownReasons.size).toBeGreaterThan(0);
  });

  it.each(fixtures)('$file: the host builds the request and accepts the response', (f) => {
    const { request } = f;
    expect(buildRequest({ ...request })).toEqual(request);
    expect(request.cmd).toBe('action.tap');
    const res = parseResponse<ActionResult>(f.response, request.id);
    if (res.ok) {
      expect(res.result.at.x).toBeGreaterThanOrEqual(0);
      expect(res.result.at.y).toBeGreaterThanOrEqual(0);
      expect(res.result.durationMs).toBeGreaterThanOrEqual(0);
      if (res.result.actedOn) expect(res.result.actedOn.path.length).toBeGreaterThan(0);
      // match is the node the target named, with its place in the snapshot (§10.1).
      const match = res.result.match;
      const ref = (request.params as { target: { node: { nodeId: string } } }).target.node;
      expect(match?.node.id).toBe(ref.nodeId);
      expect(match?.node).not.toHaveProperty('children');
      expect(match?.node.childCount).toBeGreaterThanOrEqual(0);
      expect(match?.siblingCount).toBeGreaterThanOrEqual(1);
      expect(match?.ancestors?.length).toBe(match?.path.length);
      expect(match?.ancestors?.map((a) => a.index)).toEqual([
        0,
        ...(match?.path.slice(0, -1) ?? []),
      ]);
      return;
    }
    const err = new AgentError(res.error);
    expect(knownCodes.has(err.code)).toBe(true);
    expect(err.retryable).toBe(RETRYABLE[err.code]);
    // Every error explains itself in one sentence that names the node or the parameter.
    expect(err.message.length).toBeGreaterThan(20);
    if (err.code === 'not-interactable') {
      const reason = err.details?.['reason'];
      expect(typeof reason === 'string' && knownReasons.has(reason)).toBe(true);
      // The node the checks ran on: the target, or its retargeted ancestor.
      expect(err.details?.['nodeId']).toBeTypeOf('string');
      expect(err.details?.['snapshotId']).toBe('k7q2xm4p.s-1');
    }
    if (err.code === 'stale-node') {
      expect(err.details?.['expected']).toBeTypeOf('object');
      expect(err.details).toHaveProperty('actual');
    }
  });

  it('covers a pass, both kinds of staleness and every not-interactable reason a tap can give', () => {
    const outcomes = new Set(
      fixtures.map((f) => {
        const r = f.response as {
          ok: boolean;
          error?: { code: string; details?: { reason?: string } };
        };
        return r.ok ? 'ok' : (r.error?.details?.reason ?? r.error?.code);
      }),
    );
    expect([...outcomes].sort()).toEqual(
      [
        'ok',
        'stale-node',
        'stale-snapshot',
        'invalid-request',
        'off-screen',
        'not-visible',
        'zero-size',
        'disabled',
        'keyboard-covering',
        'system-alert',
        'obscured',
        'unstable',
      ].sort(),
    );
  });

  it('retargets a text to its row and reports actedOn', () => {
    const f = fixtures.find((x) => x.file === 'tap-node-retargeted.json');
    const res = parseResponse<ActionResult>(f?.response, 'r-11');
    expect(res.ok && res.result.actedOn).toEqual({
      nodeId: 'n4',
      role: 'listitem',
      nativeType: 'android.widget.LinearLayout',
      path: [0, 0, 0, 0],
    });
  });
});
