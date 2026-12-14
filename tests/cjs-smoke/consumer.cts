// A CommonJS TypeScript consumer (module: node16). It must resolve every package's `require`
// types (the generated .d.cts files) and see them as CommonJS. Typechecked only, never run.
import prism = require('prismtest');
import core = require('@prismtest/core');
import api = require('@prismtest/api');
import web = require('@prismtest/web');
import android = require('@prismtest/android');
import html = require('@prismtest/reporter-html');
import junit = require('@prismtest/reporter-junit');
import perf = require('@prismtest/perf');
import prismApi = require('prismtest/api');
import type { RunConfig } from '@prismtest/core';

const config: prism.PrismConfig = prism.defineConfig({ testDir: 'tests', workers: 2 });
const run: RunConfig = { testDir: 'tests', retries: 1 };
const locator: core.Locator = prism.by.text('Your cart is empty');
const reporters: core.Reporter[] = [html.htmlReporter(), junit.junitReporter()];
const client: api.HttpClient = api.createHttpClient({ baseURL: 'http://localhost:3000' });
const port: number = android.DEFAULT_DEVICE_PORT;
const driverName: string = web.chromium.name;

const loadTest: typeof perf.runLoadTest = perf.runLoadTest;
const apiClient: api.HttpClient = prismApi.createHttpClient({ baseURL: 'http://localhost:3000' });

export = { config, run, locator, reporters, client, port, driverName, loadTest, apiClient };
