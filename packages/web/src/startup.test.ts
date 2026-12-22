import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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

  it.skipIf(process.platform === 'win32')(
    'follows a symlink to the binary inside a bundle',
    async () => {
      const exe = await fakeBundle('#!/bin/sh\n');
      const link = join(await tempDir(), 'chrome');
      await symlink(exe, link);
      expect(snapshotInstallation(link)).toMatchObject({
        bundle: realpathSync(exe).replace(/[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/, ''),
        bundleVersion: '143.0.1',
      });
    },
  );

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
  const helper =
    '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper';
  const updater =
    '/Library/Application Support/Google/GoogleUpdater/Current/GoogleUpdater.app/Contents/MacOS/GoogleUpdater';
  // `ps -o command=` and `ps -o comm=` (macOS gives the full program path in comm).
  const commands = [
    `  101 00:05 ${exe} --remote-debugging-pipe --user-data-dir=/tmp/a`,
    `  102 00:01 ${exe} --remote-debugging-pipe`,
    `  103 00:05 ${helper} --type=renderer`,
    `  104 01:02:03 ${updater} --server --system`,
    '  105 00:09 /usr/bin/node vitest',
  ].join('\n');
  const names = [
    `  101 00:05 ${exe}`,
    `  102 00:01 ${exe}`,
    `  103 00:05 ${helper}`,
    `  104 01:02:03 ${updater}`,
    '  105 00:09 /usr/bin/node',
  ].join('\n');

  it('counts other copies (not helpers, not itself) and names updaters', () => {
    expect(describeProcesses(commands, names, exe, 102)).toBe(
      'Other copies of this browser running: 1 (PID 101, up 00:05). ' +
        'Updater processes running: PID 104 GoogleUpdater, up 01:02:03.',
    );
  });

  it('leaves out --type= children of another browser of the same binary (Linux)', () => {
    const linux = '/opt/google/chrome/chrome';
    const out = [
      `  201 00:05 ${linux} --remote-debugging-pipe`,
      `  202 00:05 ${linux} --type=zygote --no-zygote-sandbox`,
      `  203 00:05 ${linux} --type=renderer --lang=en`,
      `  204 00:05 ${linux} --type=gpu-process`,
    ].join('\n');
    expect(describeProcesses(out, '', linux, 1)).toBe(
      'Other copies of this browser running: 1 (PID 201, up 00:05).',
    );
  });

  it('never copies an argument of another process, and matches updaters by file name only', () => {
    const secrets = ['abc123', 'hunter2', 'SECRET', 'tok-9'];
    const argv = [
      // Arguments that name an updater do not make a process one.
      '  300 00:01 /usr/bin/node /srv/keystone-proxy.js TOKEN=abc123 PASSWORD=hunter2',
      '  301 00:01 curl https://keystone.corp/v3/auth/tokens?apikey=SECRET',
      '  302 00:01 /usr/bin/python3 GoogleUpdater.py --token tok-9',
      // A real updater and a real copy, both with secret arguments.
      `  303 00:02 ${updater} --token tok-9 PASSWORD=hunter2`,
      `  304 00:03 ${exe} --user-data-dir=/tmp/x TOKEN=abc123 https://h/?apikey=SECRET`,
    ].join('\n');
    const comm = [
      '  300 00:01 /usr/bin/node',
      '  301 00:01 curl',
      '  302 00:01 /usr/bin/python3',
      `  303 00:02 ${updater}`,
      `  304 00:03 ${exe}`,
    ].join('\n');
    const text = describeProcesses(argv, comm, exe, 1) ?? '';
    expect(text).toBe(
      'Other copies of this browser running: 1 (PID 304, up 00:03). ' +
        'Updater processes running: PID 303 GoogleUpdater, up 00:02.',
    );
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/keystone|TOKEN|PASSWORD|--/);
  });

  it('prints the known updater name, not the program name, and reads truncated Linux names', () => {
    const comm = [
      '  400 00:01 /Library/Google/GoogleSoftwareUpdate/GoogleSoftwareUpdateAgent.app/Contents/MacOS/GoogleSoftwareUpdateAgent',
      '  401 00:01 GoogleUpdater-x',
      '  402 00:01 ksfetch',
    ].join('\n');
    expect(describeProcesses('', comm, exe, 1)).toBe(
      'Updater processes running: PID 400 GoogleSoftwareUpdate, up 00:01; PID 401 GoogleUpdater, up 00:01; PID 402 ksfetch, up 00:01.',
    );
  });

  it('says nothing when nothing related runs', () => {
    expect(
      describeProcesses('  105 00:09 /usr/bin/node vitest\n', '  105 00:09 node\n', exe, 1),
    ).toBeUndefined();
  });

  it('runs ps for the command lines and the program names, and reports a failed listing', async () => {
    const calls: string[][] = [];
    const run: RunCommandAsync = (file, args) => {
      calls.push([file, ...args]);
      return Promise.resolve(
        args.includes('comm=')
          ? { stdout: '', stderr: '', error: 'timed out after 1000 ms' }
          : { stdout: '', stderr: 'TOKEN=abc123' },
      );
    };
    const text = await listRelatedProcesses(exe, 1, run);
    if (process.platform === 'win32') {
      expect(text).toBeUndefined();
      return;
    }
    expect(text).toBe('Could not list processes (ps timed out after 1000 ms).');
    expect(calls).toEqual([
      ['ps', '-A', '-o', 'pid=', '-o', 'etime=', '-o', 'command='],
      ['ps', '-A', '-o', 'pid=', '-o', 'etime=', '-o', 'comm='],
    ]);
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
        ' Its installation changed on disk while it started (bundle version 1 → 2): most likely an update replaced the browser in place.' +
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
    expect(error.message).toContain('most likely an update replaced the browser in place');
    expect(error.details).toMatchObject({
      installationChange: expect.stringContaining('bundle version 143.0.1 → 144.0.2') as unknown,
    });
  });

  it('answers a cancel during the wait for the exit at once, without the startup details', async () => {
    // Closes its DevTools pipe but keeps running, so the driver waits for an exit.
    const exe = join(await tempDir(), 'browser.sh');
    await writeFile(exe, '#!/bin/sh\nexec 3>&- 4>&-\nexec sleep 30\n', { mode: 0o755 });
    const unaborted = await launchError(exe);
    expect(unaborted.message).toContain('was still running 1000 ms later');

    const controller = new AbortController();
    const launching = chromium.launch({
      headless: true,
      executablePath: exe,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    const error = await launching.then(
      () => undefined,
      (e: unknown) => e as Error & { code?: string },
    );
    expect(error?.code).toBe('cancelled');
    // Answered without the 1 s exit wait: after it, the message would say the browser was
    // still running.
    expect(error?.message).not.toContain('still running');
  });
});
