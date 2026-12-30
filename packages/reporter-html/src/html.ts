import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';

import {
  PrismError,
  formatDuration,
  formatTestError,
  maskSecrets,
  type Reporter,
  type RunError,
  type RunResult,
  type SerializedError,
  type TestAttemptResult,
  type TestCaseResult,
  type TestOutcome,
} from '@prismtest/core';

/**
 * Options of {@link htmlReporter}.
 *
 * @example
 * ```ts
 * import type { HtmlReporterOptions } from '@prismtest/reporter-html';
 *
 * const options: HtmlReporterOptions = { outputFile: 'reports/e2e.html', title: 'Checkout e2e' };
 * ```
 */
export interface HtmlReporterOptions {
  /** Where to write the report; relative paths are resolved from the current directory. Default: `test-results/report.html`. */
  readonly outputFile?: string;
  /** Heading and page title of the report. Default: `Prism test report`. */
  readonly title?: string;
  /**
   * Reserved: opening the report in a browser after the run is a follow-up.
   * Only `false` (the default) is accepted today.
   */
  readonly open?: false;
}

/** Default title of the report. */
const DEFAULT_TITLE = 'Prism test report';

/**
 * Captured output and error text longer than this (per stream and attempt, or
 * per error block) keep their first and last half, with a note of what was
 * left out, so one chatty test cannot make the report unusable.
 */
export const TEXT_LIMIT = 64_000;

/**
 * A reporter that writes one static, self-contained HTML report when the run
 * ends (RUN-3): a summary, filters by outcome, one entry per test with every
 * attempt, errors with `Expected:`/`Received:`, captured stdout/stderr and the
 * call site. Inline CSS and a small inline script only; the file loads nothing,
 * works offline and stays readable with scripts off. Text is masked by the
 * runner, and again by {@link toHtml} with the process-wide secrets.
 *
 * @param options - Output file and title. `open: true` is not supported yet.
 * @returns A reporter for `runTests({ reporters })`.
 * @throws {@link PrismError} `invalid-request` when `open` is `true`.
 *
 * @example
 * ```ts
 * import { runTests } from '@prismtest/core';
 * import { htmlReporter } from '@prismtest/reporter-html';
 *
 * await runTests({
 *   testDir: 'tests',
 *   reporters: [htmlReporter({ outputFile: 'test-results/report.html', title: 'Checkout e2e' })],
 * });
 * ```
 */
export function htmlReporter(options: HtmlReporterOptions = {}): Reporter {
  if ((options.open as unknown) === true) {
    throw new PrismError({
      code: 'invalid-request',
      message:
        'htmlReporter() option "open: true" is not supported yet: Prism does not open the report ' +
        'in a browser by itself. Remove "open" and open the file the reporter writes ' +
        `(${options.outputFile ?? 'test-results/report.html'}) yourself.`,
    });
  }
  const outputFile = resolve(options.outputFile ?? 'test-results/report.html');
  return {
    async onEnd(result) {
      await mkdir(dirname(outputFile), { recursive: true });
      await writeFile(outputFile, toHtml(result, options));
    },
  };
}

/**
 * Renders a run result as the HTML report {@link htmlReporter} writes: one
 * self-contained document. All run data is HTML-escaped into text or quoted
 * attributes; none of it goes into the `<script>` block, and a
 * Content-Security-Policy allows only the report's own script. Secrets
 * registered in this process are masked again before rendering.
 *
 * @param result - What `runTests` resolved with, or what `onEnd` received.
 * @param options - `title` of the report (default `Prism test report`).
 * @returns The HTML document, UTF-8, ending with a newline.
 *
 * @example
 * ```ts
 * import { writeFile } from 'node:fs/promises';
 * import { runTests } from '@prismtest/core';
 * import { toHtml } from '@prismtest/reporter-html';
 *
 * const result = await runTests({ testDir: 'tests' });
 * await writeFile('report.html', toHtml(result, { title: 'Smoke' }));
 * ```
 */
export function toHtml(
  result: RunResult,
  options: Pick<HtmlReporterOptions, 'title'> = {},
): string {
  const run = maskSecrets(result);
  const title =
    typeof options.title === 'string' && options.title !== ''
      ? maskSecrets(options.title)
      : DEFAULT_TITLE;
  const status = run.status === 'passed' ? 'passed' : 'failed';
  const statusText = status === 'passed' ? 'Passed' : 'Failed';

  const projects = projectIndex(run);
  // One section per file, or per project and file when the run has projects.
  const files = new Map<string, { project?: string; file: string; tests: TestCaseResult[] }>();
  for (const test of run.tests) {
    const key = `${test.project ?? ''}\n${test.relativeFile}`;
    const group = files.get(key);
    if (group === undefined) {
      files.set(key, {
        ...(test.project === undefined ? {} : { project: test.project }),
        file: test.relativeFile,
        tests: [test],
      });
    } else group.tests.push(test);
  }

  const parts: string[] = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    '<meta name="color-scheme" content="light dark">',
    '<meta name="generator" content="Prism">',
    `<title>${esc(statusText)} · ${esc(title)}</title>`,
    `<style>${CSS}${projectRules(projects.size)}</style>`,
    '</head>',
    '<body>',
    '<header>',
    `<h1>${esc(title)}</h1>`,
    `<p class="status ${status}">${statusText}${flakyNote(run)}</p>`,
    `<p class="meta">${meta(run, projects)}</p>`,
    '</header>',
    '<main>',
    summary(run),
    runErrors(run.errors),
    '<section aria-labelledby="tests-h">',
    '<h2 id="tests-h">Tests</h2>',
    filters(run, projects),
    '<p id="no-match" class="empty">No tests match the filter.</p>',
  ];
  if (run.tests.length === 0) parts.push('<p class="empty">This run has no tests.</p>');
  for (const { project, file, tests } of files.values()) {
    const at = project === undefined ? undefined : projects.get(project);
    parts.push(
      `<section class="file"${dataProject(at)}>`,
      `<h3>${projectTag(project)}${esc(file)} <span class="muted">${tests.length} ${plural(tests.length, 'test')}</span></h3>`,
    );
    for (const test of tests) parts.push(testEntry(test, run.testDir, at));
    parts.push('</section>');
  }
  parts.push('</section>', '</main>', `<script>${SCRIPT}</script>`, '</body>', '</html>', '');
  return parts.join('\n');
}

function flakyNote(run: RunResult): string {
  return run.stats.flaky !== 0 ? ` <span class="muted">(${num(run.stats.flaky)} flaky)</span>` : '';
}

function meta(run: RunResult, projects: ReadonlyMap<string, number>): string {
  const items = [
    `Started ${esc(utc(run.startTime))}`,
    `took ${esc(duration(run.durationMs))}`,
    `${num(run.workers)} ${plural(run.workers, 'worker')}`,
  ];
  if (run.shard !== undefined)
    items.push(`shard ${num(run.shard.current)} of ${num(run.shard.total)}`);
  if (projects.size > 0) {
    items.push(
      `${num(projects.size)} ${plural(projects.size, 'project')}: ${[...projects.keys()].map(esc).join(', ')}`,
    );
  }
  return items.join(' · ');
}

/**
 * The projects of the run, numbered in config order: `run.projects`, then any
 * project only a test names (a stored result may hold anything). Empty
 * without projects. Only these numbers, never names, go into ids, attributes
 * and CSS.
 */
function projectIndex(run: RunResult): Map<string, number> {
  const names = new Map<string, number>();
  const add = (name: unknown) => {
    if (typeof name === 'string' && !names.has(name)) names.set(name, names.size);
  };
  if (Array.isArray(run.projects)) run.projects.forEach(add);
  for (const test of run.tests) add(test.project);
  return names;
}

function dataProject(at: number | undefined): string {
  return at === undefined ? '' : ` data-project="${num(at)}"`;
}

function projectTag(project: string | undefined): string {
  return project === undefined ? '' : `<span class="project">${esc(project)}</span> `;
}

/**
 * CSS for the project filter, per run: project radio `i` hides the tests and
 * file sections of other projects, and shows "No tests match" when no test
 * of the project has the chosen outcome. Numbers only.
 */
function projectRules(count: number): string {
  const rules: string[] = [];
  for (let i = 0; i < count; i++) {
    const p = `#p-${i}:checked`;
    rules.push(
      `body:has(${p}) .test:not([data-project="${i}"]),body:has(${p}) .file:not([data-project="${i}"]){display:none}`,
      `body:has(#f-all:checked):has(${p}):not(:has(.test[data-project="${i}"])) #no-match{display:block}`,
      ...OUTCOMES.map(
        (o) =>
          `body:has(#f-${o}:checked):has(${p}):not(:has(.test[data-outcome="${o}"][data-project="${i}"])) #no-match{display:block}`,
      ),
    );
  }
  return rules.join('\n');
}

const OUTCOMES: readonly TestOutcome[] = ['passed', 'flaky', 'failed', 'skipped'];

function summary(run: RunResult): string {
  const cell = (key: string, label: string, n: number): string =>
    `<div class="count ${key}"><dt>${label}</dt><dd>${num(n)}</dd></div>`;
  return [
    '<section aria-labelledby="summary-h">',
    '<h2 id="summary-h" class="sr-only">Summary</h2>',
    '<dl class="counts">',
    cell('total', 'Total', run.stats.total),
    ...OUTCOMES.map((o) => cell(o, label(o), run.stats[o])),
    ...(run.errors.length > 0 ? [cell('errors', 'Run errors', run.errors.length)] : []),
    '</dl>',
    '</section>',
  ].join('\n');
}

function runErrors(errors: readonly RunError[]): string {
  if (errors.length === 0) return '';
  return [
    '<section aria-labelledby="errors-h" class="run-errors">',
    `<h2 id="errors-h">Run errors (${errors.length})</h2>`,
    '<p class="muted">Errors outside any test: a file that failed to load, a failing afterAll hook, a crashed worker, a failing reporter.</p>',
    ...errors.map(
      (e) =>
        `<article class="run-error"><h3>${esc(e.relativeFile ?? 'Run')}</h3>${errorBlock(e.error)}</article>`,
    ),
    '</section>',
  ].join('\n');
}

function filters(run: RunResult, projects: ReadonlyMap<string, number>): string {
  const radio = (value: string, text: string, n: number, checked = false): string =>
    `<input type="radio" name="filter" id="f-${value}" value="${value}"${checked ? ' checked' : ''}>` +
    `<label for="f-${value}" class="${value}">${text} <span>${num(n)}</span></label>`;
  const projectRadio = (value: string, text: string, n: number, checked = false): string =>
    `<input type="radio" name="project" id="p-${value}" value="${value}"${checked ? ' checked' : ''}>` +
    `<label for="p-${value}">${text} <span>${num(n)}</span></label>`;
  const perProject =
    projects.size === 0
      ? []
      : [
          '<fieldset class="projects"><legend class="sr-only">Show tests by project</legend>',
          projectRadio('all', 'All projects', run.stats.total, true),
          ...[...projects].map(([name, i]) =>
            projectRadio(String(i), esc(name), run.tests.filter((t) => t.project === name).length),
          ),
          '</fieldset>',
        ];
  return [
    '<div class="filters" role="search" aria-label="Filter tests">',
    '<fieldset><legend class="sr-only">Show tests by outcome</legend>',
    radio('all', 'All', run.stats.total, true),
    ...OUTCOMES.map((o) => radio(o, label(o), run.stats[o])),
    '</fieldset>',
    ...perProject,
    '<input type="search" id="search" placeholder="Search titles" aria-label="Search test titles" autocomplete="off" hidden>',
    '</div>',
  ].join('\n');
}

function testEntry(test: TestCaseResult, testDir: string, project?: number): string {
  const attempts = test.attempts;
  const head = test.titlePath.slice(0, -1);
  const name =
    (head.length > 0 ? `<span class="muted">${head.map(esc).join(' › ')} › </span>` : '') +
    esc(test.titlePath[test.titlePath.length - 1] ?? test.title);
  const summaryLine = [
    `<span class="badge ${esc(test.outcome)}">${esc(label(test.outcome))}</span>`,
    test.project === undefined ? '' : projectTag(test.project).trimEnd(),
    `<span class="title">${name}</span>`,
    `<span class="dur">${esc(duration(test.durationMs))}</span>`,
    attempts.length > 1 ? `<span class="tries">${num(attempts.length)} attempts</span>` : '',
  ].join('');

  const facts: string[] = [];
  if (test.location !== undefined) {
    const loc = test.location;
    facts.push(
      `<code>${esc(`${displayPath(loc.file, testDir)}:${loc.line}:${loc.column}`)}</code>`,
    );
  } else facts.push(`<code>${esc(test.relativeFile)}</code>`);
  if (test.retries !== 0) facts.push(`retries ${num(test.retries)}`);
  facts.push(`timeout ${test.timeoutMs === 0 ? 'none' : esc(duration(test.timeoutMs))}`);

  const only = attempts.length === 1 ? attempts[0] : undefined;
  const plain =
    only !== undefined &&
    only.errors.length === 0 &&
    only.stdout.length === 0 &&
    only.stderr.length === 0 &&
    (only.status === 'passed' || only.status === 'skipped');
  let body: string;
  if (attempts.length === 0) {
    body = '<p class="empty">The runner recorded no attempt for this test; see the run errors.</p>';
  } else if (plain) {
    // A clean single attempt: one line instead of an attempt list keeps large runs small.
    facts.push(`worker ${num(only.workerIndex)}`);
    body = '';
  } else {
    body = `<ol class="attempts">${attempts.map(attemptEntry).join('')}</ol>`;
  }
  const open = test.outcome === 'failed' ? ' open' : '';
  return `<details class="test" data-outcome="${esc(test.outcome)}"${dataProject(project)}${open}><summary>${summaryLine}</summary><div class="body"><p class="facts">${facts.join(' · ')}</p>${body}</div></details>`;
}

function attemptEntry(attempt: TestAttemptResult): string {
  const parts = [
    `<li class="attempt ${esc(attempt.status)}"><h4>Attempt ${num(attempt.attempt + 1)} · <span class="st">${esc(statusLabel(attempt.status))}</span> · ${esc(duration(attempt.durationMs))} · worker ${num(attempt.workerIndex)}</h4>`,
  ];
  if (attempt.status === 'timedOut' && attempt.errors.length === 0) {
    parts.push('<p>The attempt timed out.</p>');
  }
  for (const error of attempt.errors) parts.push(errorBlock(error));
  parts.push(output('stdout', attempt.stdout), output('stderr', attempt.stderr));
  parts.push('</li>');
  return parts.join('');
}

function output(stream: 'stdout' | 'stderr', chunks: readonly string[]): string {
  if (chunks.length === 0) return '';
  const text = chunks.join('');
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  return `<details class="output ${stream}"><summary>${stream} <span class="muted">${lines} ${plural(lines, 'line')}</span></summary>${textBlock([{ text }], 'out')}</details>`;
}

/** A run of text in a {@link textBlock}; `cls` marks an expected or received value. */
interface Segment {
  readonly text: string;
  readonly cls?: 'exp' | 'rec';
}

/**
 * An error as `formatTestError` writes it, with the whole `Expected:` and
 * `Received:` values highlighted, however many lines they span. The parts are
 * checked against `formatTestError`'s own output, so the text is exactly the
 * same as in the console and JUnit reports; if the layout ever differs, the
 * error is shown without highlighting rather than wrongly highlighted.
 */
function errorBlock(error: SerializedError): string {
  const full = formatTestError(error);
  if (error.expected === undefined && error.actual === undefined) {
    return textBlock([{ text: full }], 'error');
  }
  const head = formatTestError({ name: error.name, message: error.message });
  const withoutStack = formatTestError({ ...error, stack: undefined });
  const segments: Segment[] = [{ text: `${head}\n` }];
  if (error.expected !== undefined) {
    const neg = error.negated === true ? 'not ' : '';
    segments.push({ text: '\n' }, { text: `Expected: ${neg}${error.expected}`, cls: 'exp' });
  }
  if (error.actual !== undefined) {
    segments.push({ text: '\n' }, { text: `Received: ${error.actual}`, cls: 'rec' });
  }
  if (segments.map((x) => x.text).join('') !== withoutStack || !full.startsWith(withoutStack)) {
    return textBlock([{ text: full }], 'error');
  }
  segments.push({ text: full.slice(withoutStack.length) });
  return textBlock(segments, 'error');
}

/** A `<pre>` with escaped, optionally highlighted text and the {@link TEXT_LIMIT} cut. */
function textBlock(segments: readonly Segment[], cls: string): string {
  const length = segments.reduce((n, x) => n + x.text.length, 0);
  if (length <= TEXT_LIMIT) return `<pre class="${cls}">${render(segments)}</pre>`;
  const half = TEXT_LIMIT / 2;
  const omitted = length - TEXT_LIMIT;
  return `<pre class="${cls}">${render(slice(segments, 0, half))}<span class="omitted">\n[${omitted.toLocaleString('en-US')} characters left out]\n</span>${render(slice(segments, length - half, length))}</pre>`;
}

function render(segments: readonly Segment[]): string {
  return segments
    .map((x) =>
      x.cls === undefined ? esc(x.text) : `<span class="${x.cls}">${esc(x.text)}</span>`,
    )
    .join('');
}

/** Characters `start` to `end` of the joined segments, each keeping its class. */
function slice(segments: readonly Segment[], start: number, end: number): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  for (const x of segments) {
    const from = Math.max(start - at, 0);
    const to = Math.min(end - at, x.text.length);
    if (from < to) out.push({ ...x, text: x.text.slice(from, to) });
    at += x.text.length;
  }
  return out;
}

function displayPath(file: string, testDir: string): string {
  const rel = relative(testDir, file);
  return (rel === '' ? file : rel).split(sep).join('/');
}

function label(outcome: TestOutcome): string {
  return outcome.charAt(0).toUpperCase() + outcome.slice(1);
}

function statusLabel(status: TestAttemptResult['status']): string {
  return status === 'timedOut' ? 'timed out' : status;
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}

function duration(ms: number): string {
  return Number.isFinite(ms) ? formatDuration(Math.max(0, ms)) : 'unknown';
}

function utc(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime())
    ? 'at an unknown time'
    : `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** A number from the run as text; anything else (a stored result can hold anything) is `?`. */
function num(n: number): string {
  return Number.isFinite(n) ? String(n) : '?';
}

function esc(value: string): string {
  return escapeHtml(value);
}

const ESC = 27;

/**
 * Escapes text for HTML text and double- or single-quoted attributes
 * (`& < > " '`), removes ANSI colour sequences (CSI) and drops control
 * characters other than tab, newline and carriage return, and lone
 * surrogates.
 *
 * @param value - Any text from the run.
 * @returns Text that cannot open a tag, close an attribute or start an entity.
 *
 * @example
 * ```ts
 * escapeHtml('<img src=x onerror="alert(1)">'); // '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'
 * ```
 */
export function escapeHtml(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === ESC && value.charAt(i + 1) === '[') {
      // CSI sequence (ECMA-48): ESC [, parameter and intermediate bytes 0x20-0x3F,
      // then one final byte 0x40-0x7E. An unfinished sequence loses only the ESC.
      let j = i + 2;
      while (j < value.length && value.charCodeAt(j) >= 0x20 && value.charCodeAt(j) <= 0x3f) j++;
      const final = value.charCodeAt(j);
      if (final >= 0x40 && final <= 0x7e) i = j;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) continue;
    const c = value.charAt(i);
    if (c === '&') out += '&amp;';
    else if (c === '<') out += '&lt;';
    else if (c === '>') out += '&gt;';
    else if (c === '"') out += '&quot;';
    else if (c === "'") out += '&#39;';
    else out += c;
  }
  return out;
}

/**
 * The report's only script. A constant: no run data is ever placed in it.
 * It adds a title search and keeps the outcome filter in the URL hash; the
 * filter itself works with CSS alone.
 */
const SCRIPT = `(() => {
  'use strict';
  const search = document.getElementById('search');
  const empty = document.getElementById('no-match');
  const radios = Array.from(document.querySelectorAll('input[name="filter"]'));
  const projectRadios = Array.from(document.querySelectorAll('input[name="project"]'));
  const files = Array.from(document.querySelectorAll('section.file')).map((el) => ({
    el,
    tests: Array.from(el.querySelectorAll('details.test')).map((t) => {
      const title = t.querySelector('.title');
      return {
        el: t,
        outcome: t.dataset.outcome,
        project: t.dataset.project,
        text: title ? title.textContent.toLowerCase() : '',
      };
    }),
  }));
  const chosen = (list) => {
    const r = list.find((x) => x.checked);
    return r ? r.value : 'all';
  };
  const apply = () => {
    const outcome = chosen(radios);
    const project = chosen(projectRadios);
    const query = search ? search.value.trim().toLowerCase() : '';
    let shown = 0;
    for (const file of files) {
      let any = false;
      for (const t of file.tests) {
        const hit =
          (outcome === 'all' || t.outcome === outcome) &&
          (project === 'all' || t.project === project) &&
          (query === '' || t.text.includes(query));
        t.el.hidden = !hit;
        if (hit) { any = true; shown++; }
      }
      file.el.hidden = !any;
    }
    if (empty) empty.classList.toggle('show', shown === 0);
  };
  // The hash is the outcome, then &project=N when project N is chosen: #failed&project=1.
  const fromHash = () => {
    const parts = location.hash.slice(1).split('&');
    const r = radios.find((x) => x.value === parts[0]);
    if (r) r.checked = true;
    const p = parts.find((x) => x.startsWith('project='));
    const pr = p ? projectRadios.find((x) => x.value === p.slice('project='.length)) : undefined;
    if (pr) pr.checked = true;
  };
  const toHash = () => {
    const project = chosen(projectRadios);
    try {
      history.replaceState(null, '', '#' + chosen(radios) + (project === 'all' ? '' : '&project=' + project));
    } catch (e) { /* file:// in some browsers */ }
  };
  for (const r of radios.concat(projectRadios)) {
    r.addEventListener('change', () => {
      toHash();
      apply();
    });
  }
  if (search) {
    search.hidden = false;
    search.addEventListener('input', apply);
  }
  window.addEventListener('hashchange', () => { fromHash(); apply(); });
  fromHash();
  apply();
})();`;

const SCRIPT_HASH = createHash('sha256').update(SCRIPT, 'utf8').digest('base64');

/** Only the report's own script and inline styles; no requests of any kind. */
const CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${SCRIPT_HASH}'; base-uri 'none'; form-action 'none'`;

const filterRules = OUTCOMES.map(
  (o) =>
    `body:has(#f-${o}:checked) .test:not([data-outcome="${o}"]),` +
    `body:has(#f-${o}:checked) .file:not(:has(.test[data-outcome="${o}"])){display:none}\n` +
    `body:has(#f-${o}:checked):not(:has(.test[data-outcome="${o}"])) #no-match{display:block}`,
).join('\n');

const CSS = `
:root{color-scheme:light dark;--bg:#ffffff;--fg:#1f2328;--muted:#59636e;--border:#d1d9e0;--panel:#f6f8fa;--pass:#1a7f37;--fail:#cf222e;--flaky:#9a6700;--skip:#59636e;--focus:#0969da}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--border:#3d444d;--panel:#151b23;--pass:#3fb950;--fail:#f85149;--flaky:#d29922;--skip:#9198a1;--focus:#4493f8}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0 auto;max-width:72rem;padding:1.5rem 1rem 4rem;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
h1{font-size:1.6rem;margin:0 0 .25rem}
h2{font-size:1.2rem;margin:2rem 0 .75rem}
h3{font-size:1rem;margin:1.5rem 0 .5rem;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
h4{font-size:.9rem;font-weight:600;margin:0 0 .5rem}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.85rem}
pre{margin:.5rem 0;padding:.75rem;background:var(--panel);border:1px solid var(--border);border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:40rem;overflow:auto}
.muted{color:var(--muted);font-weight:normal}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.status{font-size:1.1rem;font-weight:600;margin:0}
.status.passed{color:var(--pass)}.status.failed{color:var(--fail)}
.meta{color:var(--muted);margin:.25rem 0 0}
.counts{display:flex;flex-wrap:wrap;gap:.75rem;margin:1.25rem 0 0;padding:0}
.count{flex:1 1 7rem;padding:.75rem 1rem;border:1px solid var(--border);border-radius:8px;background:var(--panel)}
.count dt{color:var(--muted);font-size:.85rem}.count dd{margin:0;font-size:1.5rem;font-weight:600}
.count.passed dd{color:var(--pass)}.count.failed dd,.count.errors dd{color:var(--fail)}.count.flaky dd{color:var(--flaky)}.count.skipped dd{color:var(--skip)}
.run-error h3{margin-top:1rem}
.filters{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;margin:0 0 1rem}
.filters fieldset{display:flex;flex-wrap:wrap;gap:.25rem;border:0;margin:0;padding:0}
.filters input[type=radio]{position:absolute;opacity:0;width:1px;height:1px}
.filters label{padding:.3rem .75rem;border:1px solid var(--border);border-radius:999px;cursor:pointer;user-select:none}
.filters label span{color:var(--muted)}
.filters input:checked+label{background:var(--fg);color:var(--bg);border-color:var(--fg)}
.filters input:checked+label span{color:inherit}
.filters input:focus-visible+label,#search:focus-visible,summary:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
#search{flex:1 1 14rem;padding:.35rem .6rem;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit}
.empty{color:var(--muted)}
#no-match{display:none}#no-match.show{display:block}
.test{border:1px solid var(--border);border-radius:6px;margin:.35rem 0}
.test>summary{display:flex;flex-wrap:wrap;gap:.5rem;align-items:baseline;padding:.45rem .75rem;cursor:pointer;list-style-position:inside}
.test>summary .title{flex:1 1 16rem;overflow-wrap:anywhere}
.test>summary .dur,.test>summary .tries{color:var(--muted);font-size:.85rem}
.test .body{padding:0 .75rem .75rem;border-top:1px solid var(--border)}
.facts{color:var(--muted);font-size:.85rem;margin:.5rem 0}
.badge{display:inline-block;min-width:4.2rem;text-align:center;padding:0 .4rem;border-radius:4px;font-size:.8rem;font-weight:600;color:#fff}
.project{display:inline-block;padding:0 .4rem;border:1px solid var(--border);border-radius:4px;font-size:.8rem;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-weight:600}
.badge.passed{background:var(--pass)}.badge.failed{background:var(--fail)}.badge.flaky{background:var(--flaky)}.badge.skipped{background:var(--skip)}
@media (prefers-color-scheme:dark){.badge{color:#0d1117}}
.attempts{list-style:none;margin:0;padding:0}
.attempt{margin:.75rem 0 0;padding-left:.75rem;border-left:3px solid var(--border)}
.attempt.passed{border-color:var(--pass)}.attempt.failed,.attempt.timedOut{border-color:var(--fail)}.attempt.skipped{border-color:var(--skip)}
.attempt .st{font-weight:600}
.attempt.passed .st{color:var(--pass)}.attempt.failed .st,.attempt.timedOut .st{color:var(--fail)}
.exp{color:var(--pass);font-weight:600}.rec{color:var(--fail);font-weight:600}
.omitted{color:var(--muted);font-style:italic}
.output>summary{cursor:pointer;font-size:.85rem;margin-top:.5rem}
${filterRules}
`;
