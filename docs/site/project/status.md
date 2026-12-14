# Status and roadmap

Prism is in **phase 0: foundations**. Nothing is published to npm yet.

The live task list, with each task's status and owner, is [docs/ROADMAP.md](https://github.com/robindraec09/prism/blob/main/docs/ROADMAP.md). The requirements, with their IDs (`WEB-1`, `API-4`, …), are in [docs/PRD.md](https://github.com/robindraec09/prism/blob/main/docs/PRD.md).

## Phases

| Phase | Focus | Gate to leave it |
| --- | --- | --- |
| 0 | Foundations: core, driver interface, Chromium, runner, spikes | Spikes prove the iOS runner, cloud farms and load-engine throughput are feasible |
| 1 | Web, Android, API | **Alpha:** reference suite green on web, Android and API |
| 2 | iOS and smart features (self-healing, visual testing, BDD) | **Beta:** one spec passes on web, Android and iOS |
| 3 | Performance and v1.0 (load engine, metrics, cloud farms, docs) | **v1.0:** all P0 requirements done |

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
