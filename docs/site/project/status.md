# Status and roadmap

Prism is in **phase 0: foundations**. Nothing is published to npm yet.

The live task list, with each task's status and owner, is [docs/ROADMAP.md](https://github.com/robindraec09/prism/blob/main/docs/ROADMAP.md). The requirements, with their IDs (`WEB-1`, `API-4`, …), are in [docs/PRD.md](https://github.com/robindraec09/prism/blob/main/docs/PRD.md).

## Phases

Prism is built in four phases: foundations, then web, Android and API (alpha), then iOS and smart features (beta), then performance and v1.0. Each phase ends at a gate. The [phase table in docs/ROADMAP.md](https://github.com/robindraec09/prism/blob/main/docs/ROADMAP.md#phases) lists each phase's focus, estimate and the gate to leave it.

## What works today

| Area | Status |
| --- | --- |
| Runner and CLI | `prism test` (fixtures, hooks, retries, workers, sharding, grep), `prism doctor` |
| Reporters | `list`, `junit`, `html` |
| Web UI | Chromium, Chrome and Edge over CDP; auto-waiting actions; retrying assertions |
| API testing | `api` fixture, auth helpers, response assertions, JSON Schema checks |
| Performance | Load engine skeleton: one load model, run from a script |
| Android | Agent and ADB client spikes; not usable from tests yet |
| iOS | Not started |

The [Getting started](/guide/getting-started) guide and the quick starts mark what is planned on each page.
