import { describe, expect, expectTypeOf, it } from 'vitest';

import { PROTOCOL_VERSION, toWireVersion, type ProtocolVersion } from '../index.js';

describe('toWireVersion', () => {
  it('drops the patch number of the implemented version', () => {
    expect(toWireVersion(PROTOCOL_VERSION)).toBe('1.0');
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
