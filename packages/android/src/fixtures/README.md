# Protocol fixtures

These responses were produced by the Kotlin agent's `Dispatcher` (packages/android-agent) running on the JVM against the fake login screen in `agent/src/test/kotlin/io/prismtest/agent/Fakes.kt` (the screen from protocol.md §12.2). Only `timing` was fixed so the files are stable. They were validated against `docs/design/protocol.schema.json`.

# Fake SDK tools

`fake-sdk.mjs` plays `emulator`, `adb` and `avdmanager` for `emulator.test.ts` (P1-36). The test writes wrappers for it into a temporary fake SDK; its header comment describes the state files and behaviour switches.

They are **not** recordings from a device. After the first emulator run (P0-09 "Needs a human"), replace or extend them with real responses (`node dist/spike.js --dump-tree tree.json`), keeping the request IDs the tests expect.

## `checks/` (P1-27)

Node-target `action.tap` exchanges, one per file: a pass, a retargeted pass, both kinds of staleness and every `not-interactable` reason a tap can give (protocol.md §7.2, §9.2). Each file names a fake screen (`login` or `checks`, from `Fakes.kt`), a change made after the first snapshot (`k7q2xm4p.s-1`), the request and the agent's response, with `timing` and the gesture's `durationMs` fixed. Both sides run them: the agent's `ChecksFixturesTest` replays each request against the real `Dispatcher` and expects exactly the response; `checks-fixtures.test.ts` checks that the host builds the request and accepts the response. To re-record after a deliberate change, run the agent's unit tests with `PRISM_WRITE_FIXTURES=1`, then `pnpm format`, and review the diff.
