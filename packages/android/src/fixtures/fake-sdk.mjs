/* global console, process, setInterval, clearInterval */
// Fake Android SDK tools for emulator.test.ts (P1-36). One script plays `emulator`, `adb` and
// `avdmanager`; small wrappers in a temporary fake SDK call it with the tool name first:
//   node fake-sdk.mjs <emulator|adb|avdmanager> [args…]
// State lives in files under $FAKE_SDK_STATE, so separate processes (the long-running emulator,
// each adb call) share it:
//   running/<serial>.json   one per running emulator: { avd, port, pid, bootAt, args }
//   running/<serial>.kill   written by `adb emu kill`; the emulator sees it and exits
//   calls.jsonl             every call: { tool, args, stdin }
// Behaviour switches (environment): FAKE_BOOT_MS (default 300), FAKE_EMULATOR_FAIL=1 (exits at
// once with an error), FAKE_NEVER_BOOTS=1 (sys.boot_completed stays empty),
// FAKE_AVDMANAGER_NOOP=1 (`create avd` exits 0 without creating anything), FAKE_EMULATOR_CHILD=1
// (the emulator starts a child process, as the real launcher starts qemu, and writes its pid to
// $FAKE_SDK_STATE/child.pid; the child ignores the parent and lives for at most 60 s).
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const [tool, ...args] = process.argv.slice(2);
const state = process.env.FAKE_SDK_STATE;
if (!state) {
  console.error('FAKE_SDK_STATE is not set');
  process.exit(2);
}
const runningDir = join(state, 'running');
mkdirSync(runningDir, { recursive: true });
const avdHome = process.env.ANDROID_AVD_HOME;

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function record(stdin) {
  appendFileSync(join(state, 'calls.jsonl'), `${JSON.stringify({ tool, args, stdin })}\n`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Like real adb, never lists an emulator whose process is gone, even when it was killed without
// the chance to remove its entry (SIGKILL, or taskkill /F on Windows).
function running() {
  return readdirSync(runningDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        return JSON.parse(readFileSync(join(runningDir, f), 'utf8'));
      } catch {
        return undefined;
      }
    })
    .filter((e) => e !== undefined && alive(e.pid));
}

function option(name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function emulator() {
  record('');
  if (args[0] === '-version') {
    console.log('Android emulator version 35.2.10.0 (build_id 12414864) (CL:N/A)');
    return;
  }
  if (args[0] === '-accel-check') {
    console.log('accel:\n0\nFakeAccel is installed and usable.\naccel');
    return;
  }
  if (args[0] === '-list-avds') {
    for (const f of readdirSync(avdHome)) if (f.endsWith('.ini')) console.log(f.slice(0, -4));
    return;
  }
  const avd = option('-avd');
  const port = Number(option('-port'));
  if (process.env.FAKE_EMULATOR_FAIL === '1') {
    console.error('PANIC: Missing emulator engine program for x86 CPU.');
    process.exit(1);
  }
  const serial = `emulator-${port}`;
  const avdDir = join(avdHome, `${avd}.avd`);
  if (args.includes('-wipe-data')) rmSync(join(avdDir, 'userdata-qemu.img'), { force: true });
  if (!existsSync(join(avdDir, 'userdata-qemu.img'))) {
    writeFileSync(join(avdDir, 'userdata-qemu.img'), 'fresh user data');
  }
  mkdirSync(join(avdDir, 'snapshots'), { recursive: true });
  const bootMs = Number(process.env.FAKE_BOOT_MS ?? '300');
  const file = join(runningDir, `${serial}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      avd,
      port,
      pid: process.pid,
      bootAt: process.env.FAKE_NEVER_BOOTS === '1' ? null : Date.now() + bootMs,
      args,
    }),
  );
  console.log(`INFO | fake emulator ${avd} on ${serial}`);
  if (process.env.FAKE_EMULATOR_CHILD === '1') {
    // Same process group as this launcher (not detached), like qemu under the real emulator.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
    });
    writeFileSync(join(state, 'child.pid'), String(child.pid));
  }
  const kill = join(runningDir, `${serial}.kill`);
  const parent = process.ppid;
  const timer = setInterval(() => {
    // Exit with the process that started it (the test, or on Windows the cmd.exe wrapper), so a
    // killed or crashed test never leaves a fake emulator behind.
    let parentAlive = true;
    try {
      process.kill(parent, 0);
    } catch {
      parentAlive = false;
    }
    if (existsSync(kill) || !parentAlive) {
      rmSync(file, { force: true });
      rmSync(kill, { force: true });
      clearInterval(timer);
      process.exit(0);
    }
  }, 30);
  // Killed by a signal (boot timeout): do not leave a stale entry behind.
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      rmSync(file, { force: true });
      process.exit(143);
    });
  }
}

function adb() {
  record('');
  let rest = args;
  let serial;
  if (rest[0] === '-s') {
    serial = rest[1];
    rest = rest.slice(2);
  }
  const emus = running();
  if (rest[0] === 'devices') {
    console.log('List of devices attached');
    for (const e of emus) {
      const extra = rest.includes('-l')
        ? ' product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64'
        : '';
      console.log(`emulator-${e.port}\tdevice${extra}`);
    }
    console.log('');
    return;
  }
  const emu = emus.find((e) => `emulator-${e.port}` === serial);
  if (emu === undefined) {
    console.error(`adb: device '${serial}' not found`);
    process.exit(1);
  }
  const command = rest.join(' ');
  if (command === 'emu avd name') {
    console.log(`${emu.avd}\r\nOK`);
  } else if (command === 'emu kill') {
    writeFileSync(join(runningDir, `${serial}.kill`), '');
    console.log('OK: killing emulator, bye bye');
  } else if (command === 'shell getprop sys.boot_completed') {
    console.log(emu.bootAt !== null && Date.now() >= emu.bootAt ? '1' : '');
  } else {
    console.error(`fake adb: unsupported command: ${command}`);
    process.exit(1);
  }
}

function avdmanager() {
  const stdin = args[0] === 'create' ? readStdin() : '';
  record(stdin);
  const name = option('-n');
  if (args[0] === 'create' && args[1] === 'avd') {
    if (process.env.FAKE_AVDMANAGER_NOOP === '1') {
      console.log('Loading local repository...');
      return;
    }
    const pkg = option('-k');
    const parts = pkg.split(';');
    if (!existsSync(join(process.env.ANDROID_HOME, ...parts))) {
      console.error(`Error: Package path is not valid. Valid system image paths are:\n`);
      process.exit(1);
    }
    if (!stdin.startsWith('no')) {
      console.error('Do you wish to create a custom hardware profile? [no] (no answer)');
      process.exit(1);
    }
    const ini = join(avdHome, `${name}.ini`);
    if (existsSync(ini) && !args.includes('--force')) {
      console.error(`Error: Android Virtual Device '${name}' already exists.`);
      process.exit(1);
    }
    const dir = join(avdHome, `${name}.avd`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      ini,
      `avd.ini.encoding=UTF-8\npath=${dir}\npath.rel=avd/${name}.avd\ntarget=${parts[1]}\n`,
    );
    const device = option('-d');
    writeFileSync(
      join(dir, 'config.ini'),
      [
        `AvdId=${name}`,
        `abi.type=${parts[3]}`,
        `image.sysdir.1=${parts.join('/')}/`,
        `tag.id=${parts[2]}`,
        ...(device === undefined ? [] : [`hw.device.name=${device}`]),
        '',
      ].join('\n'),
    );
    return;
  }
  if (args[0] === 'delete' && args[1] === 'avd') {
    rmSync(join(avdHome, `${name}.ini`), { force: true });
    rmSync(join(avdHome, `${name}.avd`), { recursive: true, force: true });
    console.log(`AVD '${name}' deleted.`);
    return;
  }
  console.error(`fake avdmanager: unsupported: ${args.join(' ')}`);
  process.exit(1);
}

if (tool === 'emulator') emulator();
else if (tool === 'adb') adb();
else if (tool === 'avdmanager') avdmanager();
else {
  console.error(`unknown tool ${tool}`);
  process.exit(2);
}
