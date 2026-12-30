import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  isPrismError,
  registerSecret,
  runTests,
  type RunResult,
  type TestAttemptResult,
  type TestCaseResult,
} from '@prismtest/core';

import { TEXT_LIMIT, escapeHtml, htmlReporter, toHtml } from './html.js';

const attempt = (over: Partial<TestAttemptResult> = {}): TestAttemptResult => ({
  attempt: 0,
  status: 'passed',
  durationMs: 1_500,
  startTime: Date.UTC(2026, 11, 3, 10, 0, 0),
  errors: [],
  workerIndex: 0,
  stdout: [],
  stderr: [],
  ...over,
});

const testCase = (over: Partial<TestCaseResult>): TestCaseResult => ({
  id: 'cart.test.ts#0',
  file: '/repo/tests/cart.test.ts',
  relativeFile: 'cart.test.ts',
  title: 'adds',
  titlePath: ['cart', 'adds'],
  location: { file: '/repo/tests/cart.test.ts', line: 7, column: 3 },
  retries: 0,
  timeoutMs: 30_000,
  outcome: 'passed',
  attempts: [attempt()],
  durationMs: 1_500,
  ...over,
});

const assertion = {
  name: 'PrismAssertionError',
  message: 'expect(testId="total").toHaveText("Paid") failed after 5.0s.',
  code: 'assertion-failed',
  isAssertion: true,
  matcher: 'toHaveText',
  expected: "'Paid'",
  actual: "'Pending'",
  stack: 'PrismAssertionError: expect…\n    at t (file:///repo/tests/cart.test.ts:9:5)',
};

const result = (over: Partial<RunResult>): RunResult => ({
  status: 'failed',
  tests: [],
  errors: [],
  stats: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 },
  startTime: Date.UTC(2026, 11, 3, 10, 0, 0),
  durationMs: 4_321,
  testDir: '/repo/tests',
  files: [],
  workers: 2,
  ...over,
});

/** Tags the report itself uses. Anything else in the file came from run data. */
const ALLOWED_TAGS = new Set([
  'html',
  'head',
  'meta',
  'title',
  'style',
  'body',
  'header',
  'h1',
  'h2',
  'h3',
  'h4',
  'p',
  'span',
  'main',
  'section',
  'dl',
  'div',
  'dt',
  'dd',
  'article',
  'pre',
  'fieldset',
  'legend',
  'input',
  'label',
  'details',
  'summary',
  'code',
  'ol',
  'li',
  'script',
]);

/** Every start tag in the document, with its attributes. */
function startTags(html: string): string[] {
  return html.match(/<[a-zA-Z][^>]*>/g) ?? [];
}

function scriptOf(html: string): string {
  const start = html.indexOf('<script>') + '<script>'.length;
  return html.slice(start, html.indexOf('</script>', start));
}

function entryFor(html: string, marker: string): string {
  const at = html.indexOf(marker);
  const start = html.lastIndexOf('<details class="test"', at);
  return html.slice(start, html.indexOf('</div></details>', at));
}

const failedRun = result({
  stats: { total: 4, passed: 1, failed: 1, flaky: 1, skipped: 1 },
  shard: { current: 1, total: 3 },
  tests: [
    testCase({}),
    testCase({
      id: 'cart.test.ts#1',
      title: 'pays',
      titlePath: ['cart', 'pays'],
      outcome: 'failed',
      retries: 1,
      attempts: [
        attempt({ status: 'failed', errors: [assertion], stderr: ['boom\n'] }),
        attempt({ attempt: 1, status: 'failed', errors: [assertion], workerIndex: 1 }),
      ],
      durationMs: 3_000,
    }),
    testCase({
      id: 'cart.test.ts#2',
      title: 'flaky one',
      titlePath: ['flaky one'],
      outcome: 'flaky',
      retries: 2,
      attempts: [
        attempt({
          status: 'timedOut',
          errors: [
            {
              name: 'PrismError',
              code: 'timeout',
              message: 'Test "flaky one" timed out after 30.0s.',
            },
          ],
          stdout: ['first try\n'],
        }),
        attempt({ attempt: 1, workerIndex: 1 }),
      ],
      durationMs: 31_500,
    }),
    testCase({
      id: 'other.test.ts#0',
      file: '/repo/tests/sub/other.test.ts',
      relativeFile: 'sub/other.test.ts',
      title: 'later',
      titlePath: ['later'],
      location: { file: '/repo/tests/sub/other.test.ts', line: 2, column: 6 },
      outcome: 'skipped',
      attempts: [attempt({ status: 'skipped', durationMs: 0 })],
      durationMs: 0,
    }),
  ],
  errors: [
    {
      file: '/repo/tests/broken.test.ts',
      relativeFile: 'broken.test.ts',
      error: { name: 'SyntaxError', message: 'Could not load the test file: Unexpected token' },
    },
  ],
});

describe('toHtml', () => {
  const html = toHtml(failedRun, { title: 'Checkout e2e' });

  it('is one self-contained document that loads nothing', () => {
    expect(html.startsWith('<!doctype html>\n<html lang="en">')).toBe(true);
    expect(html.endsWith('</html>\n')).toBe(true);
    expect(html).not.toMatch(/\b(src|href|action|srcset|poster)=/i);
    expect(html).not.toMatch(/url\(|@import|<link/i);
    expect(html).toContain("default-src 'none'");
  });

  it('allows exactly its own script through the Content-Security-Policy', () => {
    const script = scriptOf(html);
    const hash = createHash('sha256').update(script, 'utf8').digest('base64');
    expect(html).toContain(`script-src 'sha256-${hash}'`);
    expect(html.match(/<script/g)).toHaveLength(1);
    // No inline event handlers, which the policy would block anyway.
    for (const tag of startTags(html)) expect(tag).not.toMatch(/\son[a-z]+=/i);
  });

  it('writes the summary: title, outcome, counts, start time, duration, workers, shard', () => {
    expect(html).toContain('<title>Failed · Checkout e2e</title>');
    expect(html).toContain('<h1>Checkout e2e</h1>');
    expect(html).toContain(
      '<p class="status failed">Failed <span class="muted">(1 flaky)</span></p>',
    );
    expect(html).toContain(
      '<p class="meta">Started 2026-12-03 10:00:00 UTC · took 4.3s · 2 workers · shard 1 of 3</p>',
    );
    for (const [key, label, n] of [
      ['total', 'Total', 4],
      ['passed', 'Passed', 1],
      ['flaky', 'Flaky', 1],
      ['failed', 'Failed', 1],
      ['skipped', 'Skipped', 1],
      ['errors', 'Run errors', 1],
    ] as const) {
      expect(html).toContain(`<div class="count ${key}"><dt>${label}</dt><dd>${n}</dd></div>`);
    }
  });

  it('has an outcome filter for each outcome, the search hidden until the script shows it', () => {
    for (const o of ['all', 'passed', 'flaky', 'failed', 'skipped']) {
      expect(html).toContain(`<input type="radio" name="filter" id="f-${o}" value="${o}"`);
    }
    expect(html).toContain('id="f-all" value="all" checked>');
    expect(html).toContain('<input type="search" id="search"');
    expect(html).toMatch(/<input type="search"[^>]* hidden>/);
    // CSS-only filtering, so the filters work without the script.
    expect(html).toContain('body:has(#f-failed:checked) .test:not([data-outcome="failed"])');
  });

  it('groups tests by file with call sites relative to testDir', () => {
    expect(html).toContain('<h3>cart.test.ts <span class="muted">3 tests</span></h3>');
    expect(html).toContain('<h3>sub/other.test.ts <span class="muted">1 test</span></h3>');
    expect(html).toContain('<code>cart.test.ts:7:3</code>');
    expect(html).toContain('<code>sub/other.test.ts:2:6</code>');
    expect(html).not.toContain('/repo/tests/cart.test.ts:7');
  });

  it('shows a clean passing test on one line, without an attempt list', () => {
    const passed = entryFor(html, '<span class="title"><span class="muted">cart › </span>adds');
    expect(passed).toContain('<details class="test" data-outcome="passed">');
    expect(passed).toContain('<span class="badge passed">Passed</span>');
    expect(passed).toContain(
      '<p class="facts"><code>cart.test.ts:7:3</code> · timeout 30.0s · worker 0</p>',
    );
    expect(passed).not.toContain('<ol class="attempts">');
    expect(passed).not.toContain('class="output');
  });

  it('lists the attempt of a passing test that has output, escaped and not highlighted', () => {
    const out = toHtml(
      result({
        tests: [
          testCase({
            attempts: [attempt({ stdout: ['hello <world>\nExpected: a log line\n'] })],
          }),
        ],
      }),
    );
    const passed = entryFor(out, 'adds</span>');
    expect(passed).toContain('<ol class="attempts"><li class="attempt passed">');
    expect(passed).toContain(
      '<details class="output stdout"><summary>stdout <span class="muted">2 lines</span></summary><pre class="out">hello &lt;world&gt;\nExpected: a log line\n</pre></details>',
    );
    expect(passed).not.toContain('class="exp"');
  });

  it('highlights the whole of a multi-line expected and received value', () => {
    const out = toHtml(
      result({
        tests: [
          testCase({
            outcome: 'failed',
            attempts: [
              attempt({
                status: 'failed',
                errors: [
                  {
                    ...assertion,
                    negated: true,
                    expected: "{\n  a: 1,\n  b: '<b>'\n}",
                    actual: '[\n  1,\n  2\n]',
                  },
                ],
              }),
            ],
          }),
        ],
      }),
    );
    expect(out).toContain(
      '\n\n<span class="exp">Expected: not {\n  a: 1,\n  b: &#39;&lt;b&gt;&#39;\n}</span>\n<span class="rec">Received: [\n  1,\n  2\n]</span>\n\n    at t (file:///repo/tests/cart.test.ts:9:5)</pre>',
    );
  });

  it('highlights a received value without an expected one, and errors without either not at all', () => {
    const out = toHtml(
      result({
        tests: [
          testCase({
            outcome: 'failed',
            attempts: [
              attempt({
                status: 'failed',
                errors: [
                  { ...assertion, expected: undefined, actual: 'x\ny', stack: undefined },
                  { name: 'Error', message: 'Expected: nothing\nReceived: nothing' },
                ],
              }),
            ],
          }),
        ],
      }),
    );
    expect(out).toContain('5.0s.\n\n<span class="rec">Received: x\ny</span></pre>');
    expect(out).toContain('<pre class="error">Error: Expected: nothing\nReceived: nothing</pre>');
    expect(out.match(/class="(exp|rec)"/g)).toHaveLength(1);
  });

  it('keeps highlighting across the cut of a very long expected value', () => {
    const long = `${'e'.repeat(TEXT_LIMIT)}<end>`;
    const out = toHtml(
      result({
        tests: [
          testCase({
            outcome: 'failed',
            attempts: [attempt({ status: 'failed', errors: [{ ...assertion, expected: long }] })],
          }),
        ],
      }),
    );
    expect(out).toContain('<span class="exp">Expected: eee');
    expect(out).toContain('characters left out]');
    expect(out).toContain(
      'ee&lt;end&gt;</span>\n<span class="rec">Received: &#39;Pending&#39;</span>',
    );
  });

  it('shows a "no tests match" message with CSS alone when an outcome has no tests', () => {
    expect(html).toContain('<p id="no-match" class="empty">No tests match the filter.</p>');
    expect(html).toContain('#no-match{display:none}#no-match.show{display:block}');
    const onlyPassed = toHtml(
      result({
        stats: { total: 1, passed: 1, failed: 0, flaky: 0, skipped: 0 },
        tests: [testCase({})],
      }),
    );
    expect(onlyPassed).toContain(
      'body:has(#f-failed:checked):not(:has(.test[data-outcome="failed"])) #no-match{display:block}',
    );
    expect(scriptOf(onlyPassed)).toContain("empty.classList.toggle('show', shown === 0)");
  });

  it('opens failed tests and shows every attempt with Expected and Received', () => {
    const failed = entryFor(html, 'pays</span>');
    expect(failed).toContain('<details class="test" data-outcome="failed" open>');
    expect(failed).toContain('<span class="tries">2 attempts</span>');
    expect(failed).toContain('retries 1 · timeout 30.0s');
    expect(failed).toContain(
      '<h4>Attempt 1 · <span class="st">failed</span> · 1.5s · worker 0</h4>',
    );
    expect(failed).toContain(
      '<h4>Attempt 2 · <span class="st">failed</span> · 1.5s · worker 1</h4>',
    );
    expect(failed).toContain(
      'PrismAssertionError: expect(testId=&quot;total&quot;).toHaveText(&quot;Paid&quot;) failed after 5.0s.\n\n<span class="exp">Expected: &#39;Paid&#39;</span>\n<span class="rec">Received: &#39;Pending&#39;</span>\n\n    at t (file:///repo/tests/cart.test.ts:9:5)',
    );
    expect(failed.match(/class="exp"/g)).toHaveLength(2);
    expect(failed).toContain('<details class="output stderr"><summary>stderr');
  });

  it('shows the failed and the passing attempt of a flaky test, collapsed', () => {
    const flaky = entryFor(html, 'flaky one</span>');
    expect(flaky).toContain('<details class="test" data-outcome="flaky">');
    expect(flaky).toContain('<span class="badge flaky">Flaky</span>');
    expect(flaky).toContain(
      '<li class="attempt timedOut"><h4>Attempt 1 · <span class="st">timed out</span>',
    );
    expect(flaky).toContain('PrismError: Test &quot;flaky one&quot; timed out after 30.0s.');
    expect(flaky).toContain('first try');
    expect(flaky).toContain(
      '<li class="attempt passed"><h4>Attempt 2 · <span class="st">passed</span> · 1.5s · worker 1</h4>',
    );
  });

  it('shows skipped tests', () => {
    const skipped = entryFor(html, '>later</span>');
    expect(skipped).toContain('<details class="test" data-outcome="skipped">');
    expect(skipped).toContain('<span class="badge skipped">Skipped</span>');
    expect(skipped).not.toContain('<ol class="attempts">');
  });

  it('shows run errors', () => {
    expect(html).toContain('<h2 id="errors-h">Run errors (1)</h2>');
    expect(html).toContain(
      '<article class="run-error"><h3>broken.test.ts</h3><pre class="error">SyntaxError: Could not load the test file: Unexpected token</pre></article>',
    );
  });

  it('says when there are no tests and handles a test without attempts', () => {
    expect(toHtml(result({ status: 'passed' }))).toContain('This run has no tests.');
    expect(toHtml(result({ status: 'passed' }))).toContain(
      '<title>Passed · Prism test report</title>',
    );
    const none = toHtml(result({ tests: [testCase({ outcome: 'failed', attempts: [] })] }));
    expect(none).toContain('The runner recorded no attempt for this test; see the run errors.');
  });

  it('cuts very long output in the middle and says how much it left out', () => {
    const long = `${'a'.repeat(TEXT_LIMIT)}${'b'.repeat(1_000)}<end>`;
    const cut = toHtml(result({ tests: [testCase({ attempts: [attempt({ stdout: [long] })] })] }));
    expect(cut).toContain('[1,005 characters left out]');
    expect(cut).toContain('b&lt;end&gt;</pre>');
    expect(cut.length).toBeLessThan(TEXT_LIMIT + 20_000);
  });
});

describe('toHtml with projects (runner.md §5.3)', () => {
  const run = result({
    stats: { total: 3, passed: 2, failed: 1, flaky: 0, skipped: 0 },
    projects: ['chromium', '<b>pixel</b>'],
    tests: [
      testCase({ id: 'cart.test.ts#0@chromium', project: 'chromium' }),
      testCase({
        id: 'cart.test.ts#0@<b>pixel</b>',
        project: '<b>pixel</b>',
        outcome: 'failed',
        attempts: [attempt({ status: 'failed', errors: [assertion] })],
      }),
      testCase({
        id: 'login.test.ts#0@<b>pixel</b>',
        relativeFile: 'login.test.ts',
        project: '<b>pixel</b>',
      }),
    ],
  });
  const html = toHtml(run);

  it('has a project filter with a count per project, names escaped and numbered', () => {
    expect(html).toContain(
      '<input type="radio" name="project" id="p-all" value="all" checked><label for="p-all">All projects <span>3</span></label>',
    );
    expect(html).toContain(
      '<input type="radio" name="project" id="p-0" value="0"><label for="p-0">chromium <span>1</span></label>',
    );
    expect(html).toContain(
      '<input type="radio" name="project" id="p-1" value="1"><label for="p-1">&lt;b&gt;pixel&lt;/b&gt; <span>2</span></label>',
    );
    expect(html).not.toContain('<b>');
    expect(html).toContain('2 projects: chromium, &lt;b&gt;pixel&lt;/b&gt;');
  });

  it('shows one section per project and file, and the project on every test', () => {
    expect(html).toContain(
      '<section class="file" data-project="0">\n<h3><span class="project">chromium</span> cart.test.ts',
    );
    expect(html).toContain(
      '<section class="file" data-project="1">\n<h3><span class="project">&lt;b&gt;pixel&lt;/b&gt;</span> cart.test.ts',
    );
    expect(html.match(/<section class="file"/g)).toHaveLength(3);
    expect(html).toContain('<details class="test" data-outcome="failed" data-project="1" open>');
  });

  it('filters by project with CSS alone, combined with the outcome filter', () => {
    expect(html).toContain(
      'body:has(#p-1:checked) .test:not([data-project="1"]),body:has(#p-1:checked) .file:not([data-project="1"]){display:none}',
    );
    expect(html).toContain(
      'body:has(#f-failed:checked):has(#p-0:checked):not(:has(.test[data-outcome="failed"][data-project="0"])) #no-match{display:block}',
    );
    // The script reads the project radios and keeps the choice in the hash.
    const script = scriptOf(html);
    expect(script).toContain('input[name="project"]');
    expect(script).toContain("'&project=' + project");
  });

  it('adds no project filter to a run without projects', () => {
    const plain = toHtml(result({ tests: [testCase({})] }));
    expect(plain).not.toContain('<input type="radio" name="project"');
    expect(plain).not.toContain('data-project');
    expect(plain).not.toContain('#p-0');
  });
});

describe('toHtml escaping', () => {
  const nasty = [
    '</script><script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '"><svg onload=alert(1)>',
    "' onmouseover='alert(1)",
    '<!-- <script> --> ]]> <style>body{display:none}</style>',
    '&lt;already&gt; &amp;',
    '</details></div><a href="javascript:alert(1)">x</a>',
  ];
  const all = nasty.join(' | ');
  const run = result({
    stats: { total: 1, passed: 0, failed: 1, flaky: 0, skipped: 0 },
    tests: [
      testCase({
        id: 'x#0',
        relativeFile: `evil ${nasty[2] ?? ''}.test.ts`,
        title: all,
        titlePath: [nasty[0] ?? '', all],
        outcome: 'failed',
        attempts: [
          attempt({
            status: 'failed',
            errors: [
              {
                ...assertion,
                name: `Error${nasty[1] ?? ''}`,
                message: all,
                expected: nasty[0] ?? '',
                actual: nasty[1] ?? '',
                stack: `Error: x\n    at ${all}`,
              },
            ],
            stdout: [all, '\n'],
            stderr: [all],
          }),
        ],
      }),
    ],
    errors: [{ relativeFile: nasty[3] ?? '', error: { name: 'E', message: all } }],
  });
  const html = toHtml(run, { title: `</title>${all}` });

  it('lets no markup from titles, file names, errors, output or the title option through', () => {
    const tags = startTags(html).map((t) => /^<([a-zA-Z0-9]+)/.exec(t)?.[1]?.toLowerCase());
    for (const tag of tags) expect(ALLOWED_TAGS.has(tag ?? '')).toBe(true);
    expect(html.match(/<script/gi)).toHaveLength(1);
    expect(html.match(/<\/script/gi)).toHaveLength(1);
    expect(html.match(/<style/gi)).toHaveLength(1);
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html).not.toMatch(/<img|<svg|<a /i);
    for (const tag of startTags(html)) expect(tag).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toContain('<!--');
  });

  it('keeps the text visible, escaped', () => {
    expect(html).toContain('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&quot;&gt;&lt;svg onload=alert(1)&gt;');
    expect(html).toContain('&#39; onmouseover=&#39;alert(1)');
    expect(html).toContain('&amp;lt;already&amp;gt; &amp;amp;');
    expect(html).toContain('<span class="exp">Expected: &lt;/script&gt;');
  });

  it('prints numbers that a stored result replaced with markup as "?"', () => {
    const bad = '<b onmouseover=alert(1)>7</b>' as unknown as number;
    const out = toHtml(
      result({
        workers: bad,
        shard: { current: bad, total: bad },
        stats: { total: bad, passed: bad, failed: bad, flaky: bad, skipped: bad },
        tests: [
          testCase({ retries: bad, attempts: [attempt({ workerIndex: bad })] }),
          testCase({
            id: 'cart.test.ts#1',
            title: 'twice',
            titlePath: ['twice'],
            outcome: 'flaky',
            retries: bad,
            attempts: [
              attempt({ attempt: bad, status: 'failed', workerIndex: bad }),
              attempt({ attempt: 1, workerIndex: bad }),
            ],
          }),
        ],
      }),
    );
    for (const tag of startTags(out)) {
      expect(ALLOWED_TAGS.has(/^<([a-zA-Z0-9]+)/.exec(tag)?.[1]?.toLowerCase() ?? '')).toBe(true);
    }
    expect(out).not.toContain('onmouseover');
    expect(out).toContain('? workers · shard ? of ?');
    expect(out).toContain('<dd>?</dd>');
    expect(out).toContain('All <span>?</span></label>');
    expect(out).toContain('retries ? · timeout 30.0s · worker ?');
    expect(out).toContain('<h4>Attempt ? · <span class="st">failed</span> · 1.5s · worker ?</h4>');
    expect(out).toContain('<span class="muted">(? flaky)</span>');
  });

  it('puts no run data into the script', () => {
    expect(scriptOf(html)).toBe(scriptOf(toHtml(result({}))));
  });
});

describe('escapeHtml', () => {
  it('escapes markup and quotes, strips ANSI colours and drops control characters', () => {
    const esc = String.fromCharCode(27);
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;',
    );
    expect(escapeHtml(`${esc}[31mred${esc}[0m`)).toBe('red');
    expect(escapeHtml(`${esc}[12`)).toBe('[12');
    expect(escapeHtml(`a${String.fromCharCode(0)}b${String.fromCharCode(0x7f)}\tc\r\n`)).toBe(
      'ab\tc\r\n',
    );
    expect(escapeHtml('emoji \u{1F600} lone \uD800 end')).toBe('emoji \u{1F600} lone  end');
  });
});

describe('toHtml secrets', () => {
  it('masks secrets registered in this process, even in a stored result', () => {
    const secret = 'html-reporter-Qm93-secret';
    registerSecret(secret);
    const html = toHtml(
      result({
        tests: [
          testCase({
            outcome: 'failed',
            attempts: [
              attempt({
                status: 'failed',
                errors: [{ ...assertion, message: `login as ${secret}`, actual: `'${secret}'` }],
                stdout: [`token=${secret}\n`],
              }),
            ],
          }),
        ],
      }),
    );
    expect(html).toContain('login as ***');
    expect(html).toContain('token=***');
    expect(html).not.toContain(secret);
  });

  it('masks secrets in the title option', () => {
    const secret = 'html-title-Zx81-secret';
    registerSecret(secret);
    const html = toHtml(result({}), { title: `Run for ${secret}` });
    expect(html).toContain('<h1>Run for ***</h1>');
    expect(html).toContain('<title>Failed · Run for ***</title>');
    expect(html).not.toContain(secret);
  });
});

describe('toHtml size', () => {
  it('stays small for 1,000 tests', () => {
    const tests = Array.from({ length: 1_000 }, (_, i) =>
      testCase({
        id: `f${i % 50}.test.ts#${i}`,
        relativeFile: `area/f${i % 50}.test.ts`,
        title: `does thing number ${i}`,
        titlePath: [`feature ${i % 50}`, `does thing number ${i}`],
        location: { file: `/repo/tests/area/f${i % 50}.test.ts`, line: 10 + i, column: 3 },
        ...(i % 100 === 0
          ? {
              outcome: 'failed' as const,
              attempts: [
                attempt({ status: 'failed', errors: [assertion], stdout: ['log line\n'] }),
              ],
            }
          : {}),
      }),
    );
    const html = toHtml(
      result({ tests, stats: { total: 1_000, passed: 990, failed: 10, flaky: 0, skipped: 0 } }),
    );
    const bytes = Buffer.byteLength(html);
    // About 0.4 KB per passing test plus the fixed CSS and script (docs/design/runner.md §6.2).
    expect(bytes).toBeLessThan(600_000);
    expect(html.match(/<details class="test"/g)).toHaveLength(1_000);
  });
});

describe('htmlReporter', () => {
  it('refuses open: true with an explanation', () => {
    let error: unknown;
    try {
      htmlReporter({ open: true as unknown as false });
    } catch (e) {
      error = e;
    }
    expect(isPrismError(error)).toBe(true);
    expect(isPrismError(error) && error.code).toBe('invalid-request');
    expect(String((error as Error).message)).toContain('open the file the reporter writes');
    expect(() => htmlReporter({ open: false })).not.toThrow();
  });
});

describe('htmlReporter with a real multi-worker run', () => {
  const CORE = new URL('../../core/src/index.ts', import.meta.url).href;
  const SECRET = 'pw-Hq72-secret';
  let dir = '';
  let html = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-html-'));
    await writeFile(
      join(dir, 'a.test.mjs'),
      `import { PrismAssertionError, test } from '${CORE}';
test('flaky', (_, testInfo) => { if (testInfo.retry === 0) throw new Error('first'); });
test('asserts </script><img src=x onerror=alert(1)>', () => {
  throw new PrismAssertionError({ message: 'toHaveCount failed.', matcher: 'toHaveCount', negated: false, expected: 3, actual: 2 });
});
test.skip('later', () => {});
`,
    );
    await writeFile(
      join(dir, 'b.test.mjs'),
      `import { act, test } from '${CORE}';
test('types a password', async () => {
  const session = { capabilities: new Set(), type: async () => ({}) };
  await act(session, undefined, { kind: 'type', text: '${SECRET}', secret: true });
  console.log('password is ${SECRET}');
  console.error('<b>stderr</b>');
  throw new Error('rejected ${SECRET}');
});
test('passes', () => {});
`,
    );
    const outputFile = join(dir, 'out', 'report.html');
    await runTests({
      testDir: dir,
      workers: 2,
      retries: 1,
      reporters: [htmlReporter({ outputFile, title: 'E2E' })],
    });
    html = await readFile(outputFile, 'utf8');
  }, 60_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes the report with counts, flaky attempts, expected/actual and output', () => {
    expect(html).toContain('<h1>E2E</h1>');
    expect(html).toContain('<div class="count total"><dt>Total</dt><dd>5</dd></div>');
    expect(html).toContain('<div class="count flaky"><dt>Flaky</dt><dd>1</dd></div>');
    expect(html).toContain('<div class="count failed"><dt>Failed</dt><dd>2</dd></div>');
    expect(html).toContain('<div class="count skipped"><dt>Skipped</dt><dd>1</dd></div>');
    expect(html).toContain(
      '<span class="exp">Expected: 3</span>\n<span class="rec">Received: 2</span>',
    );
    expect(html).toContain('Error: first');
    expect(html).toContain('asserts &lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;b&gt;stderr&lt;/b&gt;');
    expect(html).toContain('<code>a.test.mjs:2:1</code>');
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it('never contains text typed with secret: true', () => {
    expect(html).toContain('password is ***');
    expect(html).toContain('rejected ***');
    expect(html).not.toContain(SECRET);
  });
});
