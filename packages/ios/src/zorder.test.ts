import { describe, expect, it } from 'vitest';
import { n, snap } from './test-tree.test-helper.js';
import { BACKGROUND, comparable, evaluateProbe, parseLastHit, PROBES } from './zorder.js';

function navTree(barFirst: boolean) {
  const under = n('button', [16, 51, 361, 104], { testId: 'fixture.underNav', name: 'Under nav' });
  const bar = n('toolbar', [0, 47, 393, 44], { testId: 'fixture.navbar' }, [
    n('button', [330, 50, 50, 38], { testId: 'fixture.navButton', name: 'Edit' }),
  ]);
  const content = n('generic', [0, 0, 393, 852], {}, [under]);
  return snap(
    n('screen', [0, 0, 393, 852], {}, [
      n('application', [0, 0, 393, 852], { name: 'PrismFixture' }, [
        n(
          'window',
          [0, 0, 393, 852],
          { testId: 'fixture.window' },
          barFirst ? [bar, content] : [content, bar],
        ),
      ]),
    ]),
  );
}

describe('z-order probes', () => {
  const barProbe = PROBES.find((p) => p.name === 'navbar.barOverContent');

  it('every probe has a unique name and a scenario', () => {
    expect(new Set(PROBES.map((p) => p.name)).size).toBe(PROBES.length);
    expect(PROBES.every((p) => p.name.startsWith(`${p.scenario}.`))).toBe(true);
  });

  it('picks the bar point in the overlap and reports snapshot order', () => {
    if (!barProbe) throw new Error('probe missing');
    const s = navTree(false);
    const p = barProbe.point(s);
    expect(p).toEqual({ x: 393 * 0.3, y: 51 + 40 / 2 });
    if (!p) return;
    const ok = evaluateProbe(barProbe, s, p, {
      id: 'fixture.navbar',
      viewClass: '_UIBarBackground',
    });
    expect(ok.agree).toBe(true);
    expect(ok.subjects.map((x) => [x.testId, x.containsPoint])).toEqual([
      ['fixture.navbar', true],
      ['fixture.underNav', true],
    ]);
    expect((ok.subjects[0]?.index ?? 0) > (ok.subjects[1]?.index ?? 0)).toBe(true);

    const wrong = evaluateProbe(barProbe, navTree(true), p, {
      id: 'fixture.navbar',
      viewClass: '',
    });
    expect(wrong.agree).toBe(false);
    expect(wrong.predictedKey).toBe('fixture.underNav');
  });

  it('returns undefined when an element is missing', () => {
    expect(barProbe?.point(snap(n('screen', [0, 0, 1, 1])))).toBeUndefined();
  });

  it('treats the window and no identifier as background', () => {
    expect(comparable('fixture.window')).toBe(BACKGROUND);
    expect(comparable('none')).toBe(BACKGROUND);
    expect(comparable(undefined)).toBe(BACKGROUND);
    expect(comparable('fixture.sheet')).toBe('fixture.sheet');
  });

  it('parses the touch record', () => {
    expect(parseLastHit('fixture.navbar#3#_UIBarBackground\n')).toEqual({
      id: 'fixture.navbar',
      n: 3,
      viewClass: '_UIBarBackground',
    });
    expect(parseLastHit('none#0')).toEqual({ id: 'none', n: 0, viewClass: '' });
    expect(parseLastHit('fixture.corner#7#UIButton#726.5,-3')).toEqual({
      id: 'fixture.corner',
      n: 7,
      viewClass: 'UIButton',
      at: { x: 726.5, y: -3 },
    });
    // Seen on iOS 26.5: UIKit reports a near-zero coordinate in exponent form.
    expect(parseLastHit('fixture.window#1#UIView#341.0,5.684341886080802e-14')?.at?.x).toBe(341);
    expect(parseLastHit('garbage')).toBeUndefined();
  });
});
