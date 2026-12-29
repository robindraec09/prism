import { describe, expect, it } from 'vitest';

import {
  assess,
  defaultCpuPlan,
  doneArtifactName,
  engineRuns,
  FLOOR_STEP,
  formatCpuList,
  fromEngine,
  fromHarness,
  HARNESS_CLOSED_STEP,
  HARNESS_OPEN_STEP,
  median,
  medianRange,
  parseCpuList,
  parseHarnessOutput,
  renderSummary,
  targetArtifactName,
  targetUrlFromArtifact,
  type EngineRow,
  type HarnessResult,
  type StepResult,
} from './reference-lib.ts';

const lat = (p50: number, p95: number, p99: number) => ({ p50Ms: p50, p95Ms: p95, p99Ms: p99 });

function harnessResult(over: Partial<HarnessResult> = {}): HarnessResult {
  return {
    rps: 5000,
    errors: 0,
    non2xx: 0,
    latency: lat(0.2, 0.5, 1),
    corrected: null,
    schedLag: null,
    unfinished: null,
    cpuUsPerRequest: 40,
    eluMax: 0.3,
    ...over,
  };
}

function engineRow(over: Partial<EngineRow> = {}): EngineRow {
  return {
    rate: 5000,
    workers: 1,
    vus: 2000,
    throughput: 4999,
    dropped: 0,
    failed: 0,
    requestsFailed: 0,
    cpuUsPerIteration: 60,
    service: lat(0.3, 0.8, 2),
    corrected: lat(1, 2, 4),
    scheduleLag: lat(0.5, 1, 3),
    maxElu: 0.5,
    warnings: [],
    ...over,
  };
}

const extra = { repeat: 1, targetCpuPct: null, loadAvg: 1 };

describe('CPU lists', () => {
  it('parses ranges and singles, sorted and distinct', () => {
    expect(parseCpuList('0-2,5')).toEqual([0, 1, 2, 5]);
    expect(parseCpuList('3,1,1-2')).toEqual([1, 2, 3]);
    expect(parseCpuList('')).toEqual([]);
  });

  it('rejects malformed lists', () => {
    expect(() => parseCpuList('a')).toThrow(/bad CPU list/);
    expect(() => parseCpuList('3-1')).toThrow(/bad CPU range/);
  });

  it('formats compactly and round-trips', () => {
    expect(formatCpuList([0, 1, 2, 5, 7, 8])).toBe('0-2,5,7-8');
    expect(formatCpuList([4])).toBe('4');
    expect(parseCpuList(formatCpuList([0, 2, 3, 4, 9]))).toEqual([0, 2, 3, 4, 9]);
  });
});

describe('defaultCpuPlan', () => {
  it('does not pin with a remote target or a single CPU', () => {
    expect(defaultCpuPlan(8, true)).toEqual({ gen: '', target: '' });
    expect(defaultCpuPlan(1, false)).toEqual({ gen: '', target: '' });
  });

  it('gives the target the last CPU on small hosts', () => {
    expect(defaultCpuPlan(4, false)).toEqual({ gen: '0-2', target: '3' });
    expect(defaultCpuPlan(2, false)).toEqual({ gen: '0', target: '1' });
  });

  it('gives the generator 8 CPUs from 16 on', () => {
    expect(defaultCpuPlan(16, false)).toEqual({ gen: '0-7', target: '8-15' });
  });
});

describe('engineRuns', () => {
  it('runs the PRD rate on 1 and 2 workers plus 5,000/s per core, capped at 8', () => {
    expect(engineRuns(3)).toBe('5000x1,5000x2,15000x3');
    expect(engineRuns(8)).toBe('5000x1,5000x2,40000x8');
    expect(engineRuns(32)).toBe('5000x1,5000x2,40000x8');
    expect(engineRuns(1)).toBe('5000x1,5000x2');
    expect(engineRuns(2)).toBe('5000x1,5000x2,10000x2');
  });
});

describe('results', () => {
  it('parses the harness RESULT line', () => {
    const out = `noise\nRESULT ${JSON.stringify(harnessResult({ rps: 123 }))}\n`;
    expect(parseHarnessOutput(out).rps).toBe(123);
    expect(() => parseHarnessOutput('nothing')).toThrow(/no RESULT/);
  });

  it('normalises harness and engine results', () => {
    const h = fromHarness(
      harnessResult({ errors: 1, non2xx: 2, unfinished: 3, schedLag: lat(0, 0, 7) }),
      { ...extra, step: 'x' },
    );
    expect(h).toMatchObject({ rate: 5000, p95: 0.5, errors: 3, dropped: 3, lagP99: 7 });
    const e = fromEngine(engineRow({ warnings: ['generator-saturated#0'] }), extra);
    expect(e).toMatchObject({
      step: 'engine 5000/s x 1 worker, 2000 VUs',
      rate: 4999,
      p95: 0.8,
      correctedP95: 2,
      lagP99: 3,
      warnings: ['generator-saturated#0'],
    });
    expect(fromEngine(engineRow({ workers: 2 }), extra).step).toBe(
      'engine 5000/s x 2 workers, 2000 VUs',
    );
  });
});

describe('median and medianRange', () => {
  it('computes medians', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNaN();
  });

  it('formats median (min–max) and skips missing values', () => {
    expect(medianRange([1, 3, 2])).toBe('2 (1–3)');
    expect(medianRange([0.1234])).toBe('0.12');
    expect(medianRange([null, null])).toBe('—');
    expect(medianRange([4999.6, 5000.2], 0)).toBe('5000 (5000–5000)');
  });
});

function sample(engineP95: number, rates = [4999, 4998]): StepResult[] {
  return [
    fromHarness(harnessResult({ latency: lat(0.05, 0.1, 0.2) }), { ...extra, step: FLOOR_STEP }),
    fromHarness(harnessResult({ latency: lat(0.2, 0.6, 1) }), {
      ...extra,
      step: HARNESS_OPEN_STEP,
    }),
    ...rates.map((rate, i) =>
      fromEngine(engineRow({ throughput: rate, service: lat(0.3, engineP95, 3) }), {
        ...extra,
        repeat: i + 1,
      }),
    ),
    fromEngine(engineRow({ workers: 2 }), extra),
    fromHarness(harnessResult({ rps: 4990 }), { ...extra, step: HARNESS_CLOSED_STEP }),
  ];
}

describe('assess and renderSummary', () => {
  it('computes overhead against the floor and the bare client', () => {
    const a = assess(sample(0.9));
    expect(a.engineHolds5000).toBe(true);
    expect(a.harnessHolds5000Vus).toBe(true);
    expect(a.engineP95).toBeCloseTo(0.9);
    expect(a.overVsFloor).toBeCloseTo(0.8);
    expect(a.overVsHarness).toBeCloseTo(0.3);
  });

  it('fails the rate check when a 5,000/s run falls short or drops', () => {
    expect(assess(sample(0.9, [4999, 4800])).engineHolds5000).toBe(false);
    expect(assess([]).engineHolds5000).toBeNull();
  });

  it('renders a table row per step and the checks', () => {
    const md = renderSummary({ node: 'v24' }, sample(1.6));
    expect(md).toContain('- node: v24');
    expect(md).toContain(`| ${FLOOR_STEP} | 1 |`);
    expect(md).toContain('| engine 5000/s x 1 worker, 2000 VUs | 2 | 4999 (4998–4999) |');
    expect(md).toContain('Overhead on p95 vs the idle floor: **1.5 ms** (target < 1 ms: NOT met)');
    const met = renderSummary({}, sample(0.5));
    expect(met).toContain('(target < 1 ms: met)');
  });

  it('lists the warning kinds of runs that warned', () => {
    const rs = [
      fromEngine(
        engineRow({ warnings: ['generator-saturated#0', 'generator-saturated#1'] }),
        extra,
      ),
    ];
    expect(renderSummary({}, rs)).toContain('| 1 (generator-saturated) |');
  });
});

describe('target artifact names', () => {
  it('round-trips IPv4, host names and IPv6', () => {
    expect(targetArtifactName('10.1.0.4', 18080, 1)).toBe('bench-target-1--10.1.0.4--18080');
    expect(targetUrlFromArtifact('bench-target-1--10.1.0.4--18080', 1)).toBe(
      'http://10.1.0.4:18080',
    );
    expect(targetUrlFromArtifact(targetArtifactName('xn--bench-host.lan', 80, 2), 2)).toBe(
      'http://xn--bench-host.lan:80',
    );
    expect(targetArtifactName('fd00::1', 18080, 1)).not.toContain(':');
    expect(targetUrlFromArtifact(targetArtifactName('fd00::1', 18080, 1), 1)).toBe(
      'http://[fd00::1]:18080',
    );
  });

  it("ignores other attempts' announcements (re-runs list them too)", () => {
    const first = targetArtifactName('10.1.0.4', 18080, 1);
    expect(targetUrlFromArtifact(first, 2)).toBeNull();
    expect(targetUrlFromArtifact(targetArtifactName('10.1.0.9', 18080, 12), 1)).toBeNull();
    expect(doneArtifactName(1)).not.toBe(doneArtifactName(2));
  });

  it('ignores other artifacts and rejects odd addresses', () => {
    expect(targetUrlFromArtifact(doneArtifactName(1), 1)).toBeNull();
    expect(targetUrlFromArtifact('bench-target-1--10.0.0.1--x', 1)).toBeNull();
    expect(() => targetArtifactName('a b', 1, 1)).toThrow(/bad target address/);
  });
});
