import { describe, expect, it } from 'vitest';

import { parseCli, parseShard } from './args.js';
import { UsageError, suggest } from './errors.js';

describe('parseCli', () => {
  it('shows help without a command, and for --help, -h and help <command>', () => {
    expect(parseCli([])).toEqual({ command: 'help', debug: false });
    expect(parseCli(['--help'])).toEqual({ command: 'help', debug: false });
    expect(parseCli(['-h'])).toEqual({ command: 'help', debug: false });
    expect(parseCli(['help', 'doctor'])).toEqual({
      command: 'help',
      topic: 'doctor',
      debug: false,
    });
    expect(parseCli(['test', '--help'])).toEqual({ command: 'help', topic: 'test', debug: false });
    expect(parseCli(['doctor', '-h'])).toEqual({ command: 'help', topic: 'doctor', debug: false });
  });

  it('shows the version for --version and -v', () => {
    expect(parseCli(['--version'])).toEqual({ command: 'version', debug: false });
    expect(parseCli(['-v'])).toEqual({ command: 'version', debug: false });
  });

  it('parses every prism test option', () => {
    expect(
      parseCli([
        'test',
        'cart',
        'tests/login.test.ts',
        '--config',
        'ci.config.ts',
        '--workers',
        '3',
        '--retries',
        '2',
        '--timeout',
        '60000',
        '--shard',
        '2/4',
        '--reporter',
        'list,junit',
        '--reporter',
        './my-reporter.mjs',
        '--forbid-only',
        '--grep',
        '@smoke|@fast',
        '--project',
        'chromium',
        '-p',
        'pixel 7',
      ]),
    ).toEqual({
      command: 'test',
      debug: false,
      args: {
        filters: ['cart', 'tests/login.test.ts'],
        config: 'ci.config.ts',
        workers: 3,
        retries: 2,
        timeoutMs: 60_000,
        shard: { current: 2, total: 4 },
        reporters: ['list', 'junit', './my-reporter.mjs'],
        forbidOnly: true,
        grep: '@smoke|@fast',
        projects: ['chromium', 'pixel 7'],
      },
    });
  });

  it('rejects an empty --project name', () => {
    expect(() => parseCli(['test', '--project', ' '])).toThrow(
      '--project got an empty name. For example: --project chromium.',
    );
    expect(() => parseCli(['test', '--project'])).toThrow(
      '--project needs a value, for example: --project chromium.',
    );
  });

  it('accepts short flags, --flag=value and --debug before or after the command', () => {
    expect(parseCli(['--debug', 'test', '-j', '1', '-g', 'checkout', '-c', 'x.mjs'])).toEqual({
      command: 'test',
      debug: true,
      args: { filters: [], workers: 1, grep: 'checkout', config: 'x.mjs' },
    });
    expect(parseCli(['test', '--retries=0', '--debug'])).toMatchObject({
      debug: true,
      args: { retries: 0 },
    });
  });

  it('leaves out what was not given, so the config file decides', () => {
    expect(parseCli(['test'])).toEqual({ command: 'test', debug: false, args: { filters: [] } });
  });

  it('parses prism doctor --require, repeatable and comma-separated, without duplicates', () => {
    expect(parseCli(['doctor'])).toEqual({ command: 'doctor', require: [], debug: false });
    expect(parseCli(['doctor', '--require', 'web,android', '--require', 'web'])).toEqual({
      command: 'doctor',
      require: ['web', 'android'],
      debug: false,
    });
  });

  it.each([
    [
      ['tset'],
      'Unknown command "tset". Did you mean "prism test"? Commands: prism test, prism doctor.',
    ],
    [
      ['--workers', '2'],
      'Unknown option "--workers". Put a command first, for example: prism test --workers.',
    ],
    [
      ['test', '--wrokers', '2'],
      'Unknown option "--wrokers" for prism test. Did you mean "--workers"?',
    ],
    [['test', '--retry', '2'], 'Did you mean "--retries"?'],
    [['test', '--workers'], '--workers needs a value, for example: --workers 2.'],
    [
      ['test', '--workers', '0'],
      '--workers must be a whole number >= 1, but got "0". For example: --workers 2.',
    ],
    [['test', '--workers', 'abc'], '--workers must be a whole number >= 1, but got "abc".'],
    [['test', '--retries', '-1'], '--retries needs a value'],
    [['test', '--retries', '1.5'], '--retries must be a whole number >= 0, but got "1.5".'],
    [
      ['test', '--timeout', '5s'],
      '--timeout must be a whole number >= 0, but got "5s". For example: --timeout 60000.',
    ],
    [
      ['test', '--shard', '3/2'],
      '--shard must be <current>/<total> with 1 <= current <= total, but got "3/2".',
    ],
    [['test', '--shard', '0/2'], 'but got "0/2"'],
    [
      ['test', '--reporter', 'list,'],
      '--reporter got an empty name. For example: --reporter junit.',
    ],
    [['test', '--grep', '(oops'], '--grep "(oops" is not a valid regular expression:'],
    [['test', '--forbid-only=yes'], '--forbid-only takes no value.'],
    [
      ['doctor', '--require', 'andriod'],
      '--require got "andriod", which is not a group of checks. Did you mean "android"? Groups: node, web, android, ios.',
    ],
    [
      ['doctor', 'android'],
      'prism doctor takes no arguments, but got "android". To make a group of checks required, use --require android.',
    ],
  ] as const)('rejects %j with a message that says what to do', (argv, message) => {
    let thrown: unknown;
    try {
      parseCli(argv);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UsageError);
    expect((thrown as Error).message).toContain(message);
  });
});

describe('parseShard', () => {
  it('parses i/n with spaces around', () => {
    expect(parseShard(' 1/3 ')).toEqual({ current: 1, total: 3 });
  });
});

describe('suggest', () => {
  it('suggests close names only', () => {
    expect(suggest('retry', ['retries', 'workers'])).toBe('retries');
    expect(suggest('WORKERS', ['retries', 'workers'])).toBe('workers');
    expect(suggest('xyz', ['retries', 'workers'])).toBeUndefined();
  });
});
