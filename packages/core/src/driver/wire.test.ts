import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  PROTOCOL_RANGE,
  PROTOCOL_VERSION,
  PrismError,
  negotiateProtocol,
  toWireVersion,
  type ProtocolRange,
  type ProtocolVersion,
} from '../index.js';

describe('toWireVersion', () => {
  it('drops the patch number of the implemented version', () => {
    expect(toWireVersion(PROTOCOL_VERSION)).toBe('1.1');
  });

  it.each([
    ['1.0', '1.0'],
    ['1.3', '1.3'],
    ['2.10.7', '2.10'],
    ['0.0.0', '0.0'],
  ])('converts %j to %j', (input, expected) => {
    expect(toWireVersion(input)).toBe(expected);
  });

  it.each(['1', '1.0.0.0', 'v1.0', '01.0', '1.00', '1.0-beta', '1.0.0-rc.1', '', ' 1.0'])(
    'rejects %j with an explanation',
    (input) => {
      expect(() => toWireVersion(input)).toThrow(RangeError);
      expect(() => toWireVersion(input)).toThrow(/expected a protocol version like "1.0"/);
    },
  );
});

describe('ProtocolVersion', () => {
  it('accepts MAJOR.MINOR', () => {
    const v: ProtocolVersion = '1.0';
    expectTypeOf(toWireVersion('1.0')).toEqualTypeOf<ProtocolVersion>();
    expect(v).toBe('1.0');
  });

  it('rejects MAJOR.MINOR.PATCH and non-numeric versions', () => {
    // @ts-expect-error -- the wire carries MAJOR.MINOR only (protocol.md §5.1)
    const full: ProtocolVersion = '1.0.0';
    // @ts-expect-error -- both parts are integers
    const fraction: ProtocolVersion = '1.5e3.0';
    // @ts-expect-error -- not a version at all
    const word: ProtocolVersion = 'one.zero';
    expect([full, fraction, word]).toHaveLength(3);
  });
});

describe('PROTOCOL_RANGE', () => {
  it('spans every minor version of major 1 up to the implemented one', () => {
    expect(PROTOCOL_RANGE).toEqual({ min: '1.0', max: toWireVersion(PROTOCOL_VERSION) });
    expect(Object.isFrozen(PROTOCOL_RANGE)).toBe(true);
  });
});

describe('negotiateProtocol', () => {
  const agent10: ProtocolRange = { min: '1.0', max: '1.0' };

  it('lets a 1.1 host work with a 1.0 agent: 1.0 is selected', () => {
    expect(PROTOCOL_RANGE.max).toBe('1.1');
    expect(negotiateProtocol(PROTOCOL_RANGE, agent10)).toBe('1.0');
  });

  it.each<[ProtocolRange, ProtocolRange, ProtocolVersion]>([
    [{ min: '1.0', max: '1.1' }, { min: '1.0', max: '1.1' }, '1.1'],
    [{ min: '1.0', max: '1.0' }, { min: '1.0', max: '1.1' }, '1.0'],
    [{ min: '1.0', max: '1.1' }, { min: '1.0', max: '1.3' }, '1.1'],
    [{ min: '1.2', max: '1.9' }, { min: '1.0', max: '1.4' }, '1.4'],
    [{ min: '1.0', max: '1.10' }, { min: '1.9', max: '2.0' }, '1.10'],
    [{ min: '1.1', max: '1.1' }, { min: '1.1', max: '1.1' }, '1.1'],
  ])('host %j and agent %j select %j', (host, agent, selected) => {
    expect(negotiateProtocol(host, agent)).toBe(selected);
  });

  it('answers version-mismatch with both ranges and the fix when they do not overlap', () => {
    const call = () => negotiateProtocol(PROTOCOL_RANGE, { min: '2.0', max: '2.1' });
    expect(call).toThrow(PrismError);
    try {
      call();
    } catch (error) {
      const e = error as PrismError;
      expect(e.code).toBe('version-mismatch');
      expect(e.retryable).toBe(false);
      expect(e.message).toBe(
        'No common protocol version: this host speaks 1.0 to 1.1, the agent 2.0 to 2.1. ' +
          'Install the agent bundled with this host version (the driver reinstalls it once by itself, protocol.md §5.2 rule 5), ' +
          'or use a host release that supports the agent.',
      );
      expect(e.details).toEqual({
        expected: { min: '1.0', max: '1.1' },
        actual: { min: '2.0', max: '2.1' },
      });
    }
  });

  it("does not select a version below the other side's minimum", () => {
    expect(() => negotiateProtocol({ min: '1.2', max: '1.3' }, agent10)).toThrow(
      /this host speaks 1\.2 to 1\.3, the agent 1\.0 to 1\.0/,
    );
  });

  it.each<[ProtocolRange, RegExp]>([
    [
      { min: '1.0.0', max: '1.1' } as unknown as ProtocolRange,
      /host\.min to be a MAJOR\.MINOR version/,
    ],
    [
      { min: '1.0', max: 'one' } as unknown as ProtocolRange,
      /host\.max to be a MAJOR\.MINOR version/,
    ],
    [{ min: '1.2', max: '1.1' }, /empty host range: min 1\.2 is above max 1\.1/],
  ])('rejects the malformed host range %j', (host, message) => {
    expect(() => negotiateProtocol(host, agent10)).toThrow(RangeError);
    expect(() => negotiateProtocol(host, agent10)).toThrow(message);
  });

  it('rejects a malformed agent range', () => {
    expect(() =>
      negotiateProtocol(PROTOCOL_RANGE, { min: '01.0', max: '1.0' } as unknown as ProtocolRange),
    ).toThrow(/agent\.min/);
  });
});
