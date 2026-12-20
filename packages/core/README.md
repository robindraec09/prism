# @prismtest/core

The engine under Prism: the session API (`launch()`), the locator engine (`by.*`), auto-wait and
the retrying `expect`, fixtures, the test runner, the reporter and plugin interfaces, and the
platform-neutral driver interface that the web, Android and iOS drivers implement.

Most projects install [`prismtest`](../prismtest/README.md) instead, which brings the `prism`
command line, the drivers and the reporters, and re-exports what tests need from this package.
Depend on `@prismtest/core` directly when you write a driver, a reporter or a plugin.

```ts
import { by, expect, launch } from '@prismtest/core';

// Needs a driver for the platform: `prismtest` registers the bundled ones.
const app = await launch({ platform: 'web', headless: true });
try {
  await app.navigate('https://example.com');
  await expect(app.find(by.role('heading', { name: 'Example Domain' }))).toBeVisible();
} finally {
  await app.close();
}
```

ESM and CommonJS (`require`, Node.js 22.12 or later) load the same implementation, so registries
such as drivers and secrets are shared however the package is loaded.

Design notes: [driver interface](../../docs/design/driver-interface.md),
[launch](../../docs/design/launch.md), [locator engine](../../docs/design/locator-engine.md),
[auto-wait](../../docs/design/auto-wait.md), [runner](../../docs/design/runner.md).
