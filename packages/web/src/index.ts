/**
 * `@prismtest/web`: Prism's web driver. Chromium over the Chrome DevTools Protocol, spoken
 * directly over `--remote-debugging-pipe` (WEB-1, P0-06), and Firefox over WebDriver BiDi on
 * Node's built-in `WebSocket` (WEB-2, P1-21 onwards). `web` picks one of them with its
 * `browser` option.
 *
 * The public surface is the drivers and browser discovery. CDP and BiDi plumbing, tree mapping
 * and page scripts are internal and may change without notice.
 */
export {
  chromium,
  createChromiumDriver,
  SHUTDOWN_WARNING_CODE,
  type ChromiumLaunchOptions,
} from './driver.js';
export {
  CHROMIUM_PATH_ENV,
  findChromium,
  type ChromiumDiscovery,
  type DiscoveryEnv,
} from './launcher.js';
export { ChromiumSession } from './session.js';
export { createFirefoxDriver, firefox, type FirefoxLaunchOptions } from './firefox-driver.js';
export {
  FIREFOX_PATH_ENV,
  FIREFOX_PREFS,
  findFirefox,
  type FirefoxDiscovery,
  type FirefoxPref,
} from './firefox-launcher.js';
export { FirefoxSession } from './firefox-session.js';
export { createWebDriver, web, type WebBrowser, type WebLaunchOptions } from './web-driver.js';
