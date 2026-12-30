import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  HOST_PROTOCOL_RANGE,
  PROTOCOL_VERSION,
  PrismError,
  isPrismError,
  negotiateProtocol,
  toWireVersion,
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

describe('negotiateProtocol', () => {
  it('offers every 1.x minor up to the implemented one', () => {
    expect(HOST_PROTOCOL_RANGE).toEqual({ min: '1.0', max: '1.1' });
    expect(Object.isFrozen(HOST_PROTOCOL_RANGE)).toBe(true);
  });

  it('lets a 1.0 agent negotiate with a 1.1 host, in 1.0', () => {
    // The P0-09 Android agent and the P0-10 iOS runner advertise exactly this.
    expect(negotiateProtocol(HOST_PROTOCOL_RANGE, { min: '1.0', max: '1.0' })).toBe('1.0');
  });

  it.each<[string, string, string, string, string]>([
    ['1.0', '1.1', '1.0', '1.1', '1.1'],
    ['1.0', '1.1', '1.0', '1.4', '1.1'],
    ['1.0', '1.1', '1.1', '1.3', '1.1'],
    ['1.0', '1.0', '1.0', '1.1', '1.0'],
    ['1.2', '1.10', '1.0', '1.9', '1.9'],
  ])('host %s..%s and agent %s..%s select %s', (hMin, hMax, aMin, aMax, selected) => {
    const range = (min: string, max: string) =>
      ({ min, max }) as { min: ProtocolVersion; max: ProtocolVersion };
    expect(negotiateProtocol(range(hMin, hMax), range(aMin, aMax))).toBe(selected);
  });

  it('fails with version-mismatch naming both ranges and the fix', () => {
    const older = (() => {
      try {
        return negotiateProtocol({ min: '2.0', max: '2.1' }, { min: '1.0', max: '1.1' });
      } catch (error) {
        return error;
      }
    })();
    expect(isPrismError(older, 'version-mismatch')).toBe(true);
    const e = older as PrismError;
    expect(e.retryable).toBe(false);
    expect(e.message).toContain('2.0 to 2.1');
    expect(e.message).toContain('1.0 to 1.1');
    expect(e.message).toContain('Reinstall the agent');
    expect(e.details).toEqual({
      expected: { min: '2.0', max: '2.1' },
      actual: { min: '1.0', max: '1.1' },
    });
    expect(() => negotiateProtocol(HOST_PROTOCOL_RANGE, { min: '2.0', max: '2.0' })).toThrow(
      /Update Prism on the host/,
    );
  });

  it('refuses an inverted range', () => {
    expect(() => negotiateProtocol(HOST_PROTOCOL_RANGE, { min: '1.1', max: '1.0' })).toThrow(
      PrismError,
    );
  });

  it('rejects malformed versions with RangeError', () => {
    expect(() =>
      negotiateProtocol(HOST_PROTOCOL_RANGE, { min: '1.0.0', max: '1.0' } as never),
    ).toThrow(/agent's version; expected MAJOR.MINOR/);
  });
});
