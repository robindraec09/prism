import { contains, hitTest, intersect, nearestTestId } from './hittest.js';
import { centerOf, walk, type Point, type Rect, type Snapshot, type UiNode } from './protocol.js';

/**
 * Z-order checks of P0-10 (protocol.md §9.2). Each probe launches a fixture scenario, picks a
 * point from the tree, predicts the topmost element with the provisional hit test, taps the
 * point, and compares with the view UIKit delivered the touch to (recorded by the fixture app).
 */

/** What the recorder reports for touches that reach no identified view. */
export const BACKGROUND = '(background)';
/** The fixture window's identifier; a touch that only reaches the window counts as background. */
const WINDOW_ID = 'fixture.window';

export interface ProbeSpec {
  /** `<scenario>.<case>`. */
  name: string;
  /** Fixture scenario (`-prismScenario`). */
  scenario: string;
  /** The question the probe answers, for the report. */
  question: string;
  /** testId that must be in the tree before probing (the screen is ready). */
  waitFor: string;
  /** testIds whose snapshot order the report lists. */
  subjects: string[];
  /** The point to tap, from the tree; `undefined` if an element it needs is missing. */
  point(s: Snapshot): Point | undefined;
}

/** Node with this testId, else the first node of this role. */
function find(root: UiNode, testId: string, role?: string): UiNode | undefined {
  let byRole: UiNode | undefined;
  for (const { node } of walk(root)) {
    if (node.testId === testId) return node;
    if (role !== undefined && byRole === undefined && node.role === role) byRole = node;
  }
  return byRole;
}

function centerOfOverlap(a: UiNode | undefined, b: UiNode | undefined): Point | undefined {
  if (a === undefined || b === undefined) return undefined;
  const r = intersect(a.bounds, b.bounds);
  return r ? centerOf(r) : undefined;
}

function centerOfId(s: Snapshot, testId: string): Point | undefined {
  const n = find(s.root, testId);
  return n ? centerOf(n.bounds) : undefined;
}

/** A point in a bar at `fx` of its width, vertically in the middle of its overlap with `under`. */
function barPoint(
  bar: UiNode | undefined,
  under: UiNode | undefined,
  fx: number,
): Point | undefined {
  if (bar === undefined || under === undefined) return undefined;
  const r: Rect | undefined = intersect(bar.bounds, under.bounds);
  if (r === undefined) return undefined;
  return { x: bar.bounds.x + bar.bounds.width * fx, y: r.y + r.height / 2 };
}

/** Every z-order probe, in run order. */
export const PROBES: readonly ProbeSpec[] = [
  {
    name: 'basic.tapMe',
    scenario: 'basic',
    question: 'Control: a plain button with nothing over it',
    waitFor: 'fixture.tapMe',
    subjects: ['fixture.tapMe'],
    point: (s) => centerOfId(s, 'fixture.tapMe'),
  },
  {
    name: 'navbar.barOverContent',
    scenario: 'navbar',
    question: 'Translucent navigation bar drawn over a scrolled button: does the bar win?',
    waitFor: 'fixture.underNav',
    subjects: ['fixture.navbar', 'fixture.underNav'],
    point: (s) =>
      barPoint(find(s.root, 'fixture.navbar', 'toolbar'), find(s.root, 'fixture.underNav'), 0.3),
  },
  {
    name: 'navbar.barButton',
    scenario: 'navbar',
    question: 'Bar button item over the same scrolled button',
    waitFor: 'fixture.underNav',
    subjects: ['fixture.navButton', 'fixture.underNav'],
    point: (s) => centerOfId(s, 'fixture.navButton'),
  },
  {
    name: 'navbar.contentBelowBar',
    scenario: 'navbar',
    question: 'Control: the part of the scrolled button below the bar',
    waitFor: 'fixture.underNav',
    subjects: ['fixture.underNav'],
    point: (s) => {
      const n = find(s.root, 'fixture.underNav');
      return n
        ? { x: n.bounds.x + n.bounds.width / 2, y: n.bounds.y + n.bounds.height - 12 }
        : undefined;
    },
  },
  {
    name: 'tabbar.barOverContent',
    scenario: 'tabbar',
    question: 'Translucent tab bar drawn over a scrolled button: does the bar win?',
    waitFor: 'fixture.underTab',
    subjects: ['fixture.tabbar', 'fixture.underTab'],
    point: (s) =>
      barPoint(find(s.root, 'fixture.tabbar', 'tablist'), find(s.root, 'fixture.underTab'), 0.25),
  },
  {
    name: 'tabbar.tabButton',
    scenario: 'tabbar',
    question: 'The centre of the first tab button, which lies over the same scrolled button',
    waitFor: 'fixture.underTab',
    subjects: ['fixture.tabbar', 'fixture.underTab'],
    point: (s) => {
      for (const { node } of walk(s.root)) {
        // iOS 26 nests tab buttons inside the floating group, so they map to `button`, not `tab`.
        if ((node.role === 'tab' || node.role === 'button') && node.name === 'First') {
          return centerOf(node.bounds);
        }
      }
      return undefined;
    },
  },
  {
    name: 'tabbar.contentAboveBar',
    scenario: 'tabbar',
    question: 'Control: the part of the scrolled button above the bar',
    waitFor: 'fixture.underTab',
    subjects: ['fixture.underTab'],
    point: (s) => {
      const n = find(s.root, 'fixture.underTab');
      return n ? { x: n.bounds.x + n.bounds.width / 2, y: n.bounds.y + 12 } : undefined;
    },
  },
  {
    name: 'sheet.coveredButton',
    scenario: 'sheet',
    question: 'Medium-detent sheet over a button of the presenting screen',
    waitFor: 'fixture.sheetButton',
    subjects: ['fixture.behindBottom', 'fixture.sheet', 'fixture.sheetButton'],
    point: (s) => centerOfId(s, 'fixture.behindBottom') ?? fallbackBehindBottom(s),
  },
  {
    name: 'sheet.dimmedArea',
    scenario: 'sheet',
    question: 'Dimmed area above the sheet, over a button of the presenting screen',
    waitFor: 'fixture.sheetButton',
    subjects: ['fixture.behindTop', 'fixture.sheet'],
    point: (s) => centerOfId(s, 'fixture.behindTop') ?? fallbackBehindTop(s),
  },
  {
    name: 'sheet.sheetButton',
    scenario: 'sheet',
    question: 'Control: a button inside the sheet',
    waitFor: 'fixture.sheetButton',
    subjects: ['fixture.sheetButton'],
    point: (s) => centerOfId(s, 'fixture.sheetButton'),
  },
  {
    name: 'overlap.readingOrderAgrees',
    scenario: 'overlap',
    question:
      'Overlapping siblings, front added last and placed below-right (reading order = drawing order)',
    waitFor: 'fixture.overlapA.front',
    subjects: ['fixture.overlapA.back', 'fixture.overlapA.front'],
    point: (s) =>
      centerOfOverlap(
        find(s.root, 'fixture.overlapA.back'),
        find(s.root, 'fixture.overlapA.front'),
      ),
  },
  {
    name: 'overlap.readingOrderDisagrees',
    scenario: 'overlap',
    question:
      'Overlapping siblings, front added last but placed above-left (reading order ≠ drawing order)',
    waitFor: 'fixture.overlapB.front',
    subjects: ['fixture.overlapB.back', 'fixture.overlapB.front'],
    point: (s) =>
      centerOfOverlap(
        find(s.root, 'fixture.overlapB.back'),
        find(s.root, 'fixture.overlapB.front'),
      ),
  },
  {
    name: 'reorder.accessibilityElements',
    scenario: 'reorder',
    question: 'Same pair, container sets accessibilityElements = [front, back]',
    waitFor: 'fixture.overlapA.front',
    subjects: ['fixture.overlapA.back', 'fixture.overlapA.front'],
    point: (s) =>
      centerOfOverlap(
        find(s.root, 'fixture.overlapA.back'),
        find(s.root, 'fixture.overlapA.front'),
      ),
  },
  {
    name: 'overlay.unlabelledCover',
    scenario: 'overlay',
    question: 'Button under an unlabelled view that takes the touch (known gap)',
    waitFor: 'fixture.overlay.button',
    subjects: ['fixture.overlay.button'],
    point: (s) => centerOfId(s, 'fixture.overlay.button'),
  },
  {
    name: 'landscape.tapMe',
    scenario: 'landscape',
    question: 'App locked to landscape right: frames and tap coordinates (§2.6)',
    waitFor: 'fixture.tapMe',
    subjects: ['fixture.tapMe'],
    point: (s) => centerOfId(s, 'fixture.tapMe'),
  },
  {
    name: 'landscape.corner',
    scenario: 'landscape',
    question: 'App locked to landscape right: a button near the bottom-right corner',
    waitFor: 'fixture.corner',
    subjects: ['fixture.corner'],
    point: (s) => centerOfId(s, 'fixture.corner'),
  },
  {
    name: 'landscapeLeft.tapMe',
    scenario: 'landscapeLeft',
    question: 'App locked to landscape left: frames and tap coordinates (§2.6)',
    waitFor: 'fixture.tapMe',
    subjects: ['fixture.tapMe'],
    point: (s) => centerOfId(s, 'fixture.tapMe'),
  },
  {
    name: 'landscapeLeft.corner',
    scenario: 'landscapeLeft',
    question: 'App locked to landscape left: a button near the bottom-right corner',
    waitFor: 'fixture.corner',
    subjects: ['fixture.corner'],
    point: (s) => centerOfId(s, 'fixture.corner'),
  },
];

// When the presenting screen's elements are hidden from accessibility under a sheet, the probe
// still needs a point over them: the fixture lays them out at fixed fractions of the screen.
function fallbackBehindBottom(s: Snapshot): Point {
  return { x: s.screen.width / 2, y: s.screen.height * 0.75 + 30 };
}
function fallbackBehindTop(s: Snapshot): Point {
  return { x: s.screen.width / 2, y: Math.min(140, s.screen.height * 0.2) };
}

/** A touch the fixture recorded. */
export interface RecordedTouch {
  /** Nearest accessibilityIdentifier on the touched view's superview chain, or `none`. */
  id: string;
  /** Touch counter. */
  n: number;
  /** Class of the view UIKit delivered the touch to. */
  viewClass: string;
  /** Touch location in window coordinates, when recorded. */
  at?: Point;
}

/**
 * Parses the fixture's `<id>#<n>#<viewClass>#<x>,<y>` record (the last two parts optional).
 *
 * @example
 * ```ts
 * parseLastHit('fixture.navbar#3#UIButton#120.5,91'); // { id: 'fixture.navbar', n: 3, viewClass: 'UIButton', at: { x: 120.5, y: 91 } }
 * ```
 */
export function parseLastHit(text: string): RecordedTouch | undefined {
  const num = '(-?[\\d.]+(?:[eE][-+]?\\d+)?)';
  const m = new RegExp(`^(.*?)#(\\d+)(?:#([^#]*))?(?:#${num},${num})?$`).exec(text.trim());
  if (!m) return undefined;
  const touch: RecordedTouch = { id: m[1] ?? '', n: Number(m[2]), viewClass: m[3] ?? '' };
  if (m[4] !== undefined && m[5] !== undefined) touch.at = { x: Number(m[4]), y: Number(m[5]) };
  return touch;
}

/** Maps a recorder or prediction id to the comparison key (window and nothing are background). */
export function comparable(id: string | undefined): string {
  if (id === undefined || id === 'none' || id === '' || id === WINDOW_ID) return BACKGROUND;
  return id;
}

export interface SubjectOrder {
  testId: string;
  /** Pre-order index in the snapshot, or `null` when the element is not in the tree. */
  index: number | null;
  bounds: Rect | null;
  /** Whether the probe point lies inside the element's frame. */
  containsPoint: boolean;
}

export interface ProbeOutcome {
  name: string;
  scenario: string;
  question: string;
  point: Point | null;
  /** Element the provisional hit test picks. */
  predicted: {
    testId: string | null;
    role: string;
    nativeType: string;
    name: string | null;
  } | null;
  /** Its comparison key (nearest testId, or background). */
  predictedKey: string;
  /** Where UIKit delivered the touch, from the fixture's recorder. */
  actualKey: string;
  actualViewClass: string;
  /** Where the touch landed, in window coordinates. */
  actualPoint: Point | null;
  /** Runner tap diagnostics. */
  tapDebug?: Record<string, unknown>;
  agree: boolean;
  subjects: SubjectOrder[];
  screen: Snapshot['screen'];
  error?: string;
}

/**
 * Combines a snapshot taken before the tap, the probe point and the recorded touch.
 *
 * @example
 * ```ts
 * const outcome = evaluateProbe(spec, snapshot, point, { id: 'fixture.navbar', n: 3, viewClass: 'UINavigationBar' });
 * ```
 */
export function evaluateProbe(
  spec: ProbeSpec,
  snapshot: Snapshot,
  point: Point,
  actual: RecordedTouch | { id: string; viewClass: string; at?: Point },
): ProbeOutcome {
  const hit = hitTest(snapshot.root, point);
  const predictedKey = comparable(nearestTestId(hit));
  const actualKey = comparable(actual.id);
  const indexOf = new Map<string, { index: number; node: UiNode }>();
  let i = 0;
  for (const { node } of walk(snapshot.root)) {
    if (node.testId !== null && !indexOf.has(node.testId))
      indexOf.set(node.testId, { index: i, node });
    i++;
  }
  return {
    name: spec.name,
    scenario: spec.scenario,
    question: spec.question,
    point,
    predicted: hit
      ? {
          testId: hit.node.testId,
          role: hit.node.role,
          nativeType: hit.node.nativeType,
          name: hit.node.name,
        }
      : null,
    predictedKey,
    actualKey,
    actualViewClass: actual.viewClass,
    actualPoint: actual.at ?? null,
    agree: predictedKey === actualKey,
    subjects: spec.subjects.map((testId) => {
      const found = indexOf.get(testId);
      return {
        testId,
        index: found?.index ?? null,
        bounds: found?.node.bounds ?? null,
        containsPoint: found ? contains(found.node.bounds, point) : false,
      };
    }),
    screen: snapshot.screen,
  };
}
