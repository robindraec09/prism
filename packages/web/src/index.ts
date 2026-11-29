/**
 * `@prismtest/web`: Prism's web driver. Phase 0 (P0-06): Chromium over the Chrome DevTools
 * Protocol, spoken directly over `--remote-debugging-pipe` (WEB-1). Firefox over WebDriver
 * BiDi (WEB-2) follows.
 */
export { CallGate, toPrismError } from './call-gate.js';
export { CdpConnection, CdpError, type SendOptions } from './cdp/connection.js';
export { PipeTransport, type CdpTransport } from './cdp/transport.js';
export { chromium, createChromiumDriver, type ChromiumLaunchOptions } from './driver.js';
export {
  browserQueryExpression,
  buildMatch,
  locatorStrategy,
  matchTestId,
  toFindResult,
  toMatchedNode,
  unsupportedLocator,
} from './find.js';
export { imageSize } from './image.js';
export {
  CHROMIUM_PATH_ENV,
  chromiumArgs,
  chromiumCandidates,
  findChromium,
  launchBrowserProcess,
  type BrowserProcess,
  type BrowserProcessOptions,
  type ChromiumArgsOptions,
  type ChromiumDiscovery,
  type DiscoveryEnv,
} from './launcher.js';
export {
  CHROMIUM_CAPABILITIES,
  ChromiumSession,
  keyForChar,
  type ChromiumSessionInit,
} from './session.js';
export { normaliseText } from './text.js';
export {
  SNAPSHOT_STYLES,
  buildSnapshot,
  fingerprintOf,
  isNameFromContent,
  mapAxRole,
  type BuildSnapshotInput,
  type BuiltSnapshot,
  type CdpAxNode,
  type CdpCaptureSnapshot,
  type CdpDocumentSnapshot,
  type CdpLayoutTree,
  type CdpNodeTree,
  type NodeEntry,
  type Viewport,
} from './tree.js';
