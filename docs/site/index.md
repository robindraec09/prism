---
layout: home

hero:
  name: Prism
  text: UI, API and performance testing in one TypeScript tool
  tagline: One API, one runner, one report. Our own drivers for web, Android and iOS; no Selenium, Playwright or Appium underneath.
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Project status
      link: /project/status

features:
  - title: Web UI
    details: Chromium over the Chrome DevTools Protocol, with auto-waiting actions and retrying assertions. Firefox over WebDriver BiDi is planned.
    link: /quick-start/web
  - title: API testing
    details: An api fixture with its own cookie jar, auth helpers, retrying response assertions and JSON Schema checks.
    link: /quick-start/api
  - title: Performance testing
    details: Load scenarios are TypeScript functions on the same HTTP engine as your API tests. Early skeleton.
    link: /quick-start/performance
  - title: Android and iOS
    details: Native and hybrid apps through our own on-device agents. Planned for phase 1 (Android) and phase 2 (iOS).
    link: /quick-start/android
---

::: warning Early development
Prism is in phase 0 (foundations). Nothing is published to npm yet, and APIs can change. Pages marked **Planned** describe features that do not exist yet. See [Status and roadmap](/project/status).
:::

## What is Prism?

Prism tests web, native mobile and hybrid apps through the UI, tests their APIs, and measures their performance under load. You write TypeScript tests with one API and run them with one CLI, `prism`.

<<< @/examples/home/cart.test.ts

- **Reliable by default.** Every element action waits for its element to be visible, stable, enabled and not covered.
- **Explains failures.** When an action cannot find its element, the error names the locator and the closest matches.
- **No telemetry.** Secrets and auth tokens are masked in logs and reports.
- **MIT licensed.**

Next: [Getting started](/guide/getting-started).
