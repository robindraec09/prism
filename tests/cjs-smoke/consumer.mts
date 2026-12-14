// An ES module TypeScript consumer (module: node16). It must resolve every package's `import`
// types (the .d.ts files). Typechecked only, never run.
import { by, defineConfig, type PrismConfig } from 'prismtest';
import type { Locator, Reporter, RunConfig } from '@prismtest/core';
import { createHttpClient, type HttpClient } from '@prismtest/api';
import { chromium } from '@prismtest/web';
import { DEFAULT_DEVICE_PORT } from '@prismtest/android';
import { htmlReporter } from '@prismtest/reporter-html';
import { junitReporter } from '@prismtest/reporter-junit';
import { runLoadTest } from '@prismtest/perf';
import { createHttpClient as createApiClient } from 'prismtest/api';

export const config: PrismConfig = defineConfig({ testDir: 'tests', workers: 2 });
export const run: RunConfig = { testDir: 'tests', retries: 1 };
export const locator: Locator = by.text('Your cart is empty');
export const reporters: Reporter[] = [htmlReporter(), junitReporter()];
export const client: HttpClient = createHttpClient({ baseURL: 'http://localhost:3000' });
export const port: number = DEFAULT_DEVICE_PORT;
export const driverName: string = chromium.name;
export const loadTest: typeof runLoadTest = runLoadTest;
export const apiClient: HttpClient = createApiClient({ baseURL: 'http://localhost:3000' });
