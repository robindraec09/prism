import type { RequestMetrics } from '@prismtest/api';
import { describe, expect, test } from 'vitest';

import {
  errorMessage,
  MAX_ERROR_MESSAGES,
  MAX_REQUEST_KEYS,
  OTHER_ERRORS,
  OTHER_KEY,
  requestKey,
  RunMetrics,
  ThreadMetrics,
} from './metrics.js';

function record(over: Partial<RequestMetrics> & { totalMs?: number }): RequestMetrics {
  return {
    name: undefined,
    method: 'GET',
    url: 'http://h/x',
    status: 200,
    error: undefined,
    redirect: false,
    startTime: 0,
    timings: { total: over.totalMs ?? 1 } as RequestMetrics['timings'],
    bytesSent: 0,
    bytesReceived: 0,
    encodedBodySize: 0,
    socketReused: true,
    retries: 0,
    tags: {},
    ...over,
  };
}

describe('requestKey', () => {
  test('uses the name, else method and URL without the query', () => {
    expect(requestKey({ name: 'login', method: 'POST', url: 'http://h/a?b=1' })).toBe('login');
    expect(requestKey({ name: undefined, method: 'GET', url: 'http://h/a?token=***' })).toBe(
      'GET http://h/a',
    );
  });
});

describe('errorMessage', () => {
  test('one line with the error name and code, truncated', () => {
    const err = Object.assign(new Error('socket\n  hang up'), { code: 'NETWORK' });
    expect(errorMessage(err)).toBe('Error [NETWORK]: socket hang up');
    expect(errorMessage('nope')).toBe('Thrown value: nope');
    expect(errorMessage(new Error('x'.repeat(500))).length).toBe(200);
  });
});

describe('ThreadMetrics + RunMetrics', () => {
  test('counts requests per key, skips followed redirect hops, merges across workers', () => {
    const a = new ThreadMetrics();
    const b = new ThreadMetrics();
    a.onRequest(record({ name: 'home', totalMs: 2 }));
    a.onRequest(record({ name: 'home', status: 302, redirect: true }));
    a.onRequest(record({ name: 'home', status: 503, totalMs: 4 }));
    b.onRequest(record({ name: 'home', status: undefined, totalMs: 8 }));
    b.onRequest(record({ name: 'api', status: 404 }));
    const run = new RunMetrics();
    run.add(a.flush());
    run.add(b.flush());
    const byKey = run.byRequest(1000);
    expect(Object.keys(byKey)).toEqual(['api', 'home']);
    expect(byKey['home']).toMatchObject({
      count: 3,
      failed: 2,
      statuses: { '0': 1, '200': 1, '503': 1 },
      throughput: 3,
    });
    // 4,000 µs sits in a 2 µs wide bucket; percentiles report its highest value.
    expect(byKey['home']?.latency).toMatchObject({ count: 3, minMs: 2, maxMs: 8, p50Ms: 4.001 });
    const all = run.http(2000);
    expect(all).toMatchObject({ count: 4, failed: 3, errorRate: 0.75, throughput: 2 });
  });

  test('flush starts a new interval', () => {
    const t = new ThreadMetrics();
    t.onRequest(record({}));
    t.iterationStarted(5);
    t.iterationEnded(10, 15);
    t.arrivalQueued();
    const first = t.flush();
    expect(first.requests).toHaveLength(1);
    expect([first.started, first.completed, first.queued]).toEqual([1, 1, 1]);
    const second = t.flush();
    expect(second.requests).toEqual([]);
    expect([second.started, second.completed, second.queued]).toEqual([0, 0, 0]);
    expect(second.iterationDuration.total).toBe(0);
  });

  test('caps distinct request keys and error messages', () => {
    const t = new ThreadMetrics();
    for (let i = 0; i < MAX_REQUEST_KEYS + 5; i++) {
      t.onRequest(record({ url: `http://h/item/${i}` }));
      t.iterationEnded(1, 1, { thrown: new Error(`e${i}`) });
    }
    const d = t.flush();
    expect(d.requests).toHaveLength(MAX_REQUEST_KEYS + 1);
    expect(d.requests.find((r) => r.key === OTHER_KEY)?.count).toBe(5);
    expect(d.errors).toHaveLength(MAX_ERROR_MESSAGES + 1);
    expect(new Map(d.errors).get(OTHER_ERRORS)).toBe(MAX_REQUEST_KEYS + 5 - MAX_ERROR_MESSAGES);
  });

  test('iteration stats: scheduled, censoring flag and throughput', () => {
    const t = new ThreadMetrics();
    t.iterationStarted(0);
    t.iterationEnded(1000, 1000);
    t.iterationStarted(0);
    t.iterationEnded(2000, 2000, { thrown: new Error('x') });
    t.iterationStarted(0);
    t.iterationInterrupted(3000);
    t.iterationDropped(4000);
    t.arrivalsDue(4);
    const run = new RunMetrics();
    run.add(t.flush());
    const it = run.iterations(500);
    expect(it).toMatchObject({
      scheduled: 4,
      started: 3,
      completed: 1,
      failed: 1,
      dropped: 1,
      missed: 0,
      interrupted: 1,
      throughput: 4,
      correctedIsLowerBound: true,
    });
    expect(it.corrected.count).toBe(4);
    expect(it.corrected.maxMs).toBe(4);
    expect(it.duration.count).toBe(2);
    expect(run.errorList()).toEqual([{ message: 'Error: x', count: 1 }]);
  });

  test('after interrupting(), requests ending with an error count as interrupted, not failed', () => {
    const t = new ThreadMetrics();
    t.onRequest(record({ name: 'a', status: 500 }));
    t.onRequest(record({ name: 'a', status: undefined, error: new Error('reset') as never }));
    t.interrupting();
    t.onRequest(record({ name: 'a', status: undefined, error: new Error('hang up') as never }));
    t.onRequest(record({ name: 'b', status: 200, error: new Error('aborted body') as never }));
    t.onRequest(record({ name: 'a', status: 200 })); // finished normally after the interrupt
    const d = t.flush();
    const a = d.requests.find((r) => r.key === 'a');
    expect(a).toMatchObject({ count: 3, failed: 2, interrupted: 1 });
    expect(a?.latency.total).toBe(3);
    expect(d.requests.find((r) => r.key === 'b')).toMatchObject({ count: 0, interrupted: 1 });
    const run = new RunMetrics();
    run.add(d);
    expect(run.http(1000)).toMatchObject({ count: 3, failed: 2, interrupted: 2 });
    expect(run.byRequest(1000)['b']).toMatchObject({ count: 0, interrupted: 1, statuses: {} });
  });

  test('a shortfall against the plan or the reported due count counts as dropped and missed', () => {
    const t = new ThreadMetrics();
    t.iterationStarted(0);
    t.iterationEnded(1000, 1000);
    t.arrivalsDue(3); // a worker said 3 were due but accounted for 1
    const run = new RunMetrics();
    run.add(t.flush());
    expect(run.iterations(1000)).toMatchObject({
      scheduled: 3,
      started: 1,
      dropped: 2,
      missed: 2,
      correctedIsLowerBound: true,
    });
    // The plan wins over what the workers reported.
    expect(run.iterations(1000, 5)).toMatchObject({ scheduled: 5, dropped: 4, missed: 4 });
    // `due` is reported once: later deltas carry 0.
    expect(t.flush().due).toBe(0);
  });
});
