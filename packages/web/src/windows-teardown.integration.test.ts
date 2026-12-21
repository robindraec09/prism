/**
 * Windows teardown against real Chrome (P0-27n), not Node stand-ins: Chrome's sandboxed
 * processes refuse the full access that `Get-Process` asks for, and its children keep exiting
 * after the browser has gone, which stand-ins do not reproduce. Covers the CIM snapshot opt-out
 * (`PRISM_WINDOWS_PROCESS_SNAPSHOT=cim`), Constrained Language Mode and the profile-listing
 * fallback of P0-27e. Windows only; CI requires a browser (see chromium.integration.test.ts).
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { CdpConnection } from './cdp/connection.js';
import {
  findChromium,
  launchBrowserProcess,
  listWindowsProcesses,
  parseWindowsKillOutput,
  parseWindowsTreeKillOutput,
  runCommandAsync,
  runWindowsProcessScript,
  runWindowsTreeKill,
  windowsBrowserTreeRows,
  windowsKillScript,
  windowsTreeKillScript,
  WINDOWS_CLOCK_SLACK_MS,
  WINDOWS_SNAPSHOT_ENV,
  type BrowserProcess,
  type WindowsProcess,
} from './launcher.js';

const browserPath = findChromium().path;
const LAUNCH_ARGS = ['--no-proxy-server'];

/** Short label for a Chrome process: its `--type`, or `browser`/`other`. */
const kind = (row: WindowsProcess): string =>
  /--type=([\w-]+)/.exec(row.commandLine ?? '')?.[1] ?? (row.commandLine ?? '?').slice(0, 40);

const isRenderer = (row: WindowsProcess): boolean =>
  /--type=renderer\b/.test(row.commandLine ?? '');

/** The process table, logged; throws when it cannot be read. */
async function table(label: string, timeoutMs = 30_000): Promise<WindowsProcess[]> {
  const listing = await listWindowsProcesses({ timeoutMs });
  console.log(
    `[windows-teardown] listing (${label}): ${listing.failure ?? `${String(listing.processes.length)} processes`} in ${String(listing.elapsedMs)} ms`,
  );
  if (listing.processes === undefined)
    throw new Error(`could not list processes: ${listing.failure}`);
  return listing.processes;
}

/** What still names the profile, logged as `pid type` pairs. */
async function leftovers(label: string, userDataDir: string): Promise<WindowsProcess[]> {
  const rows = windowsBrowserTreeRows(await table(label), userDataDir);
  console.log(
    `[windows-teardown] ${label}: ${String(rows.length)} processes still named the profile${rows.length === 0 ? '' : `: ${rows.map((r) => `${String(r.pid)} ${kind(r)}`).join(', ')}`}`,
  );
  return rows;
}

/** Whether a row is still running: same PID and creation time, with threads, in a fresh table. */
function stillRunning(rows: readonly WindowsProcess[], now: readonly WindowsProcess[]): number[] {
  return rows
    .filter((r) => now.some((n) => n.pid === r.pid && n.createdUs === r.createdUs))
    .map((r) => r.pid);
}

/** Runs a script with Windows PowerShell under Constrained Language Mode. */
async function underClm(script: string): Promise<string> {
  expect(script).not.toMatch(/^'@/m);
  const out = await runCommandAsync(
    `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(
        [
          "$src = @'",
          script,
          "'@",
          "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'",
          "'M' + $ExecutionContext.SessionState.LanguageMode",
          "try { Invoke-Expression $src } catch { 'E' + $_.Exception.Message + ' @ ' + $_.ScriptStackTrace + ' @ ' + $_.InvocationInfo.PositionMessage }",
        ].join('\n'),
        'utf16le',
      ).toString('base64'),
    ],
    60_000,
  );
  const stdout = out.stdout.trim();
  console.log(
    `[windows-teardown] under CLM: ${stdout} | stderr: ${out.stderr
      .replace(/_x000D__x000A_/g, ' ')
      .replace(/<[^>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim()}`,
  );
  expect(stdout).toContain('MConstrainedLanguage');
  return out.stdout;
}

describe.runIf(process.platform === 'win32' && browserPath !== undefined)(
  'Windows teardown with real Chrome (P0-27n)',
  () => {
    // The run's first Get-CimInstance query starts WMI's provider host (10-30 s on a runner),
    // paid here so the tests' listings run warm (as in launcher.test.ts).
    beforeAll(async () => {
      await listWindowsProcesses({ timeoutMs: 110_000 });
    }, 120_000);

    /**
     * Launches Chrome with a page, so a sandboxed renderer runs, and resolves once that
     * renderer is listed. The CDP connection stays open: closing it makes Chrome quit.
     */
    const launch = async (): Promise<{
      browser: BrowserProcess;
      cdp: CdpConnection;
      launchedAtMs: number;
      children: WindowsProcess[];
    }> => {
      if (browserPath === undefined) throw new Error('unreachable: the suite needs a browser');
      const launchedAtMs = Date.now();
      const browser = await launchBrowserProcess({
        executablePath: browserPath,
        headless: true,
        args: LAUNCH_ARGS,
      });
      const cdp = new CdpConnection(browser.transport);
      await cdp.send('Browser.getVersion', {}, { signal: AbortSignal.timeout(30_000) });
      await cdp.send(
        'Target.createTarget',
        { url: 'data:text/html,<p>prism</p>' },
        { signal: AbortSignal.timeout(30_000) },
      );
      let children: WindowsProcess[] = [];
      for (let tries = 0; tries < 10 && !children.some(isRenderer); tries++) {
        children = windowsBrowserTreeRows(await table('launched'), browser.userDataDir).filter(
          (r) => r.pid !== browser.pid,
        );
      }
      console.log(
        `[windows-teardown] browser ${String(browser.pid)}: ${children.map((r) => `${String(r.pid)} ${kind(r)}`).join(', ')}`,
      );
      expect(children.some(isRenderer)).toBe(true);
      return { browser, cdp, launchedAtMs, children };
    };

    /** Ends the browser; the teardown itself must clear what is left. */
    const finish = async (browser: BrowserProcess, cdp: CdpConnection): Promise<void> => {
      const outcome = await browser.kill(0);
      cdp.close();
      console.log(`[windows-teardown] final kill(0): ${String(browser.teardownReport())}`);
      expect(outcome).toEqual({ cleared: true });
      expect(await leftovers('after the final kill', browser.userDataDir)).toEqual([]);
    };

    it('kill(0) with the CIM opt-out ends the tree, then lists by profile ( CIM , any case)', async () => {
      vi.stubEnv(WINDOWS_SNAPSHOT_ENV, ' CIM ');
      const { browser, cdp } = await launch();
      try {
        const outcome = await browser.kill(0);
        const report = String(browser.teardownReport());
        console.log(`[windows-teardown] kill(0), opt-out: ${report}`);
        expect(outcome).toEqual({ cleared: true });
        expect(report).toMatch(/^mode listed, remaining none,/);
        expect(report).toContain('walkSnapshot cim');
        expect(report).toContain('walkHandles framework');
        expect(await leftovers('after kill(0), opt-out', browser.userDataDir)).toEqual([]);
      } finally {
        cdp.close();
        await browser.kill(0);
      }
    }, 120_000);

    it('a clean close with the CIM opt-out ends what the browser left, then lists by profile', async () => {
      vi.stubEnv(WINDOWS_SNAPSHOT_ENV, 'cim');
      const { browser, cdp } = await launch();
      try {
        await cdp
          .send('Browser.close', {}, { signal: AbortSignal.timeout(10_000) })
          .catch(() => undefined);
        await browser.exited;
        const outcome = await browser.kill();
        const report = String(browser.teardownReport());
        console.log(`[windows-teardown] clean close, opt-out: ${report}`);
        expect(outcome).toEqual({ cleared: true });
        expect(report).toMatch(/^mode clean-exit, remaining none,/);
        expect(report).toContain('walkSnapshot cim');
        expect(await leftovers('after a clean close, opt-out', browser.userDataDir)).toEqual([]);
      } finally {
        cdp.close();
        await browser.kill(0);
      }
    }, 120_000);

    it('the CIM walk ends a live browser’s sandboxed renderer through limited-rights handles', async () => {
      const { browser, cdp, launchedAtMs, children } = await launch();
      try {
        // An upper bound of now: the walk leaves the browser itself running, so its children
        // are not exiting on their own; each must be opened and ended by the walk.
        const walk = await runWindowsTreeKill(
          {
            browserPid: browser.pid ?? -1,
            notBeforeUs: (launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
            notAfterUs: Date.now() * 1_000,
            waitMs: 2_000,
            forceCim: true,
          },
          60_000,
        );
        console.log(`[windows-teardown] CIM walk of a live browser: ${JSON.stringify(walk)}`);
        expect(walk).toMatchObject({ snapshot: 'cim', handles: 'framework', remaining: [] });
        expect(walk.failure).toBeUndefined();
        for (const r of children.filter(isRenderer)) {
          expect(walk.killed.find((k) => k.pid === r.pid)?.status).toBe('exited');
        }
        expect(walk.killed.filter((k) => k.status.startsWith('error'))).toEqual([]);
        expect(stillRunning(children, await table('after the CIM walk'))).toEqual([]);
      } finally {
        await finish(browser, cdp);
      }
    }, 120_000);

    it('the P0-27e fallback ends a live browser’s sandboxed renderer through limited-rights handles', async () => {
      const { browser, cdp, children } = await launch();
      try {
        const run = await runWindowsProcessScript({
          targets: children,
          waitMs: 2_000,
          list: true,
          timeoutMs: 60_000,
        });
        console.log(
          `[windows-teardown] fallback on a live browser: handles ${String(run.handles)}, ${JSON.stringify(run.killed)}${run.failure === undefined ? '' : `, ${run.failure}`}`,
        );
        expect(run.failure).toBeUndefined();
        expect(run.handles).toBe('framework');
        for (const r of children.filter(isRenderer)) {
          expect(run.killed?.find((k) => k.pid === r.pid)?.status).toBe('exited');
        }
        expect(run.killed?.filter((k) => k.status.startsWith('error'))).toEqual([]);
        expect(stillRunning(children, run.processes ?? [])).toEqual([]);
      } finally {
        await finish(browser, cdp);
      }
    }, 120_000);

    it('under Constrained Language Mode the walk ends the browser and waits for its exiting children', async () => {
      const { browser, cdp, launchedAtMs, children } = await launch();
      try {
        // No upper bound: Node holds the browser's handle, so its PID stays its own.
        const out = await underClm(
          windowsTreeKillScript({
            browserPid: browser.pid ?? -1,
            notBeforeUs: (launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
            waitMs: 2_000,
          }),
        );
        const walk = parseWindowsTreeKillOutput(out);
        expect(walk).toMatchObject({
          snapshot: 'cim',
          handles: 'get-process',
          browser: 'exited',
          remaining: [],
        });
        expect(stillRunning(children, await table('after the CLM walk'))).toEqual([]);
      } finally {
        await finish(browser, cdp);
      }
    }, 120_000);

    it('under Constrained Language Mode the P0-27e fallback waits for the children of a killed browser', async () => {
      const { browser, cdp, children } = await launch();
      try {
        // Ends the browser, as the teardown does before the fallback runs; its job object then
        // ends the sandboxed children, which may refuse Get-Process while they exit.
        process.kill(browser.pid ?? -1);
        const out = await underClm(windowsKillScript(children, 2_000, true));
        const { killed, processes, handles } = parseWindowsKillOutput(out);
        expect(handles).toBe('get-process');
        expect(killed?.map((k) => k.pid).sort()).toEqual(children.map((r) => r.pid).sort());
        expect(processes).toBeDefined();
        expect(stillRunning(children, processes ?? [])).toEqual([]);
      } finally {
        await finish(browser, cdp);
      }
    }, 120_000);
  },
);
