# @prismtest/reporter-junit

JUnit XML reports for the Prism test runner (P0-07, RUN-3). No runtime dependencies besides
`@prismtest/core`.

```ts
import { runTests } from '@prismtest/core';
import { junitReporter } from '@prismtest/reporter-junit';

await runTests({
  testDir: 'tests',
  retries: 1,
  reporters: [junitReporter({ outputFile: 'test-results/junit.xml' })],
});
```

The file follows the Surefire flavour that Jenkins, GitLab, GitHub test-report actions and most CI
servers read:

- one `<testsuite>` per test file, one `<testcase>` per test (`name` is the describe path and title
  joined with ` › `, `classname` and `file` the file relative to `testDir`, `line` the call site);
- assertion failures as `<failure>`, other errors as `<error>`, both with `Expected:` and
  `Received:` lines for assertions;
- earlier attempts of a retried test as `<flakyFailure>`/`<flakyError>` when it passed in the end,
  `<rerunFailure>`/`<rerunError>` when it never did, with `prism.outcome` and `prism.attempts`
  properties;
- captured output in `<system-out>`/`<system-err>`;
- run errors (a file that failed to load, a failing `afterAll`, a crashed worker) as a test case
  named `[run error]`.

Secret text is masked by the runner before it reaches any reporter. See
[`docs/design/runner.md`](../../docs/design/runner.md) §6.1.
