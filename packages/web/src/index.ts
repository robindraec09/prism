/**
 * `@prismtest/web`: Prism's web driver. Phase 0 (P0-06): Chromium over the Chrome DevTools
 * Protocol, spoken directly over `--remote-debugging-pipe` (WEB-1). Firefox over WebDriver
 * BiDi (WEB-2) follows.
 *
 * The public surface is the driver and browser discovery. CDP plumbing, tree mapping and page
 * scripts are internal and may change without notice.
 */
export {
  chromium,
  createChromiumDriver,
  SHUTDOWN_WARNING_CODE,
  type ChromiumLaunchOptions,
} from './driver.js';
export {
  CHROMIUM_CHANNEL_NAMES,
  CHROMIUM_CHANNELS,
  CHROMIUM_PATH_ENV,
  findChromium,
  type ChromiumChannel,
  type ChromiumDiscovery,
  type DiscoveryEnv,
  type FindChromiumOptions,
} from './launcher.js';
export { ChromiumSession } from './session.js';
