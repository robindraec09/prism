# @prismtest/reporter-html

A static, self-contained HTML report for the Prism test runner (P0-07b, RUN-3). No runtime
dependencies besides `@prismtest/core`.

```ts
import { runTests } from '@prismtest/core';
import { htmlReporter } from '@prismtest/reporter-html';

await runTests({
  testDir: 'tests',
  retries: 1,
  reporters: [htmlReporter({ outputFile: 'test-results/report.html', title: 'Checkout e2e' })],
});
```

`toHtml(result, { title })` returns the same document as a string, for tools that write the file
themselves.

The report is **one file** with inline CSS and a small inline script. It loads nothing (no fonts,
images or requests), so it works offline, from `file://`, as a CI artifact or as an attachment. It
shows:

- the run outcome, start time (UTC), duration, workers and shard, and the counts per outcome;
- run errors (a file that failed to load, a failing `afterAll`, a crashed worker);
- filters by outcome (passed, flaky, failed, skipped) and, with scripts on, a title search;
- one entry per test, grouped by file, with its call site, retries, timeout and every attempt:
  status, duration, worker, errors with highlighted `Expected:` and `Received:` lines, and captured
  stdout and stderr. Failed tests are expanded.

Everything is readable with scripts off: entries are plain `<details>` elements and the outcome
filters work with CSS alone. Light and dark themes follow the system setting.

**Safety.** All test data (titles, messages, stacks, output) is HTML-escaped; none of it is placed in
the script, and a Content-Security-Policy allows only the report's own script and no requests.
Secret text is masked by the runner before it reaches any reporter, and `toHtml` masks the secrets
registered in its process again.

**Size.** About 9 KB fixed plus 0.36 KB per passing test: 368 KB for 1,000 passing tests, 469 KB
for 1,000 tests with 5 % failed, flaky and skipped each, 1.6 MB if all 1,000 fail twice. Output and error text over 64,000 characters per stream and attempt keep their first and
last 32,000 characters.

`open: true` (open the report after the run) is not supported yet. See
[`docs/design/runner.md`](../../docs/design/runner.md) §6.2.
