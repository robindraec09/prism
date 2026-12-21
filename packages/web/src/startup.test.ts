import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isPrismError } from '@prismtest/core';
import { afterEach, describe, expect, it } from 'vitest';

import { chromium } from './driver.js';
import type { RunCommandAsync } from './launcher.js';
import {
  describeProcesses,
  describeStartupFailure,
  installationChange,
  listRelatedProcesses,
  snapshotInstallation,
} from './startup.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'prism-startup-'));
  dirs.push(dir);
  return dir;
}

const plist = (version: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n` +
  `<key>CFBundleShortVersionString</key>\n<string>${version}</string>\n</dict></plist>\n`;

/** A macOS-style app bundle: `Fake.app/Contents/{MacOS/Fake, Info.plist, Frameworks/…}`. */
async function fakeBundle(script: string, version = '143.0.1'): Promise<string> {
  const app = join(await tempDir(), 'Fake Browser.app');
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true });
  await mkdir(
    join(app, 'Contents', 'Frameworks', 'Fake Framework.framework', 'Versions', version),
    {
      recursive: true,
    },
  );
  await writeFile(join(app, 'Contents', 'Info.plist'), plist(version));
  const exe = join(app, 'Contents', 'MacOS', 'Fake Browser');
  await writeFile(exe, script, { mode: 0o755 });
  return exe;
}

describe('installation snapshots (P0-27p)', () => {
  it('reads an app bundle and names an in-place update', async () => {
    const exe = await fakeBundle('#!/bin/sh\n');
    const before = snapshotInstallation(exe);
    expect(before.bundleVersion).toBe('143.0.1');
    expect(before.frameworkVersions).toEqual(['143.0.1']);
    expect(installationChange(before, snapshotInstallation(exe))).toBeUndefined();

    const app = exe.replace(/[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/, '');
    await mkdir(
      join(app, 'Contents', 'Frameworks', 'Fake Framework.framework', 'Versions', '144.0.2'),
    );
    await writeFile(join(app, 'Contents', 'Info.plist'), plist('144.0.2'));
    await rm(exe);
    await writeFile(exe, '#!/bin/sh\n# new\n', { mode: 0o755 });
    expect(installationChange(before, snapshotInstallation(exe))).toMatch(
      /^bundle version 143\.0\.1 → 144\.0\.2; framework versions 143\.0\.1 → 143\.0\.1, 144\.0\.2; the executable was (replaced|rewritten); Info\.plist was (replaced|rewritten)$/,
    );
  });

  it('names a missing executable, and needs no bundle', async () => {
    const exe = join(await tempDir(), 'chrome');
    await writeFile(exe, '#!/bin/sh\n', { mode: 0o755 });
    const before = snapshotInstallation(exe);
    expect(before.bundle).toBeUndefined();
    await rm(exe);
    expect(installationChange(before, snapshotInstallation(exe))).toBe('the executable is gone');
  });
});

describe('describeProcesses', () => {
  const exe = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const ps = [
    `  101 00:05 ${exe} --remote-debugging-pipe --user-data-dir=/tmp/a`,
    `  102 00:01 ${exe} --remote-debugging-pipe`,
    `  103 00:05 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper --type=renderer`,
    '  104 01:02:03 /Library/Application Support/Google/GoogleUpdater/Current/GoogleUpdater.app/Contents/MacOS/GoogleUpdater --server --system',
    '  105 00:09 /usr/bin/node vitest',
  ].join('\n');

  it('counts other copies (not helpers, not itself) and names updaters', () => {
    expect(describeProcesses(ps, exe, 102)).toBe(
      'Other copies of this browser running: 1 (PID 101, up 00:05). ' +
        'Updater processes running: PID 104 GoogleUpdater, up 01:02:03.',
    );
  });

  it('says nothing when nothing related runs', () => {
    expect(describeProcesses('  105 00:09 /usr/bin/node vitest\n', exe, 1)).toBeUndefined();
  });

  it('reports a failed listing instead of guessing', async () => {
    const run: RunCommandAsync = () =>
      Promise.resolve({ stdout: '', stderr: '', error: 'timed out after 1000 ms' });
    const text = await listRelatedProcesses(exe, 1, run);
    if (process.platform === 'win32') expect(text).toBeUndefined();
    else expect(text).toBe('Could not list processes (ps timed out after 1000 ms).');
  });
});

describe('describeStartupFailure', () => {
  it('says how the browser exited and that it printed nothing', () => {
    expect(
      describeStartupFailure({
        exit: { code: null, signal: 'SIGKILL', afterMs: 23.4 },
        waitedMs: 1000,
        stderr: '',
      }),
    ).toBe(
      ' The browser closed it by exiting 23 ms after it was started, killed by signal SIGKILL; it wrote nothing to stderr.' +
        ' Something outside Prism killed it before it printed anything (the operating system, for example macOS when the app’s files do not match its code signature, or an out-of-memory killer); the installation itself looked unchanged.',
    );
  });

  it('names an in-place update, other processes and the output', () => {
    const text = describeStartupFailure({
      exit: { code: 1, signal: null, afterMs: 40 },
      waitedMs: 1000,
      stderr: 'dlopen failed',
      installationChange: 'bundle version 1 → 2',
      processes: 'Updater processes running: PID 4 GoogleUpdater, up 00:10.',
    });
    expect(text).toBe(
      ' The browser closed it by exiting 40 ms after it was started, with exit code 1.' +
        ' Its installation changed on disk while it started (bundle version 1 → 2): an updater replaced the browser in place.' +
        ' Turn off automatic browser updates on this machine, or point executablePath (PRISM_CHROMIUM_PATH) at a copy no updater touches.' +
        ' Updater processes running: PID 4 GoogleUpdater, up 00:10. Browser output:\ndlopen failed',
    );
  });

  it('says when the browser was still running after closing the pipe', () => {
    expect(describeStartupFailure({ exit: undefined, waitedMs: 1000, stderr: '' })).toBe(
      ' The browser closed it but was still running 1000 ms later, so it was killed.',
    );
  });
});

/** Launches through the driver and returns the launch error. */
async function launchError(executablePath: string): Promise<Error & { details?: unknown }> {
  const error = await chromium.launch({ headless: true, executablePath }).then(
    async (session) => {
      await session.close();
      throw new Error('the launch succeeded');
    },
    (e: unknown) => e as Error & { details?: unknown },
  );
  expect(isPrismError(error)).toBe(true);
  return error;
}

// Stand-in browsers are shell scripts: they exit at once, closing the DevTools pipe (fds 3, 4)
// before any answer, like the macOS CI failures of P0-27p.
describe.skipIf(process.platform === 'win32')('a browser that exits during startup', () => {
  it('reports its exit code and all of its stderr', async () => {
    const exe = join(await tempDir(), 'browser.sh');
    await writeFile(
      exe,
      '#!/bin/sh\necho "first line" >&2\necho "dlopen failed: boom" >&2\nexit 3\n',
      {
        mode: 0o755,
      },
    );
    const error = await launchError(exe);
    expect(error.message).toMatch(
      /started but its DevTools connection failed \(Browser\.getVersion: connection closed\)\. The browser closed it by exiting \d+ ms after it was started, with exit code 3\./,
    );
    expect(error.message).toContain('Browser output:\nfirst line\ndlopen failed: boom');
    expect(error.details).toMatchObject({ exit: { code: 3, signal: null } });
  });

  it('reports a kill by signal with no output', async () => {
    const exe = join(await tempDir(), 'browser.sh');
    await writeFile(exe, '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 });
    const error = await launchError(exe);
    expect(error.message).toContain('killed by signal SIGKILL; it wrote nothing to stderr.');
    expect(error.message).toContain('the installation itself looked unchanged');
  });

  it('names an update that replaced the app while it started', async () => {
    // The stand-in "updates" its own bundle, then exits like a browser whose files changed.
    const exe = await fakeBundle(
      [
        '#!/bin/sh',
        'app="$(cd "$(dirname "$0")/../.." && pwd)"',
        `printf '%s' '${plist('144.0.2')}' > "$app/Contents/Info.plist"`,
        'mkdir -p "$app/Contents/Frameworks/Fake Framework.framework/Versions/144.0.2"',
        'exit 1',
        '',
      ].join('\n'),
    );
    const error = await launchError(exe);
    expect(error.message).toContain(
      'Its installation changed on disk while it started (bundle version 143.0.1 → 144.0.2; framework versions 143.0.1 → 143.0.1, 144.0.2; Info.plist was',
    );
    expect(error.message).toContain('an updater replaced the browser in place');
    expect(error.details).toMatchObject({
      installationChange: expect.stringContaining('bundle version 143.0.1 → 144.0.2') as unknown,
    });
  });
});
