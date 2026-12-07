import { describe, expect, it } from 'vitest';

import { parseDoctorArgs, parseShard, parseTestArgs } from './args.js';
import { CliError, isCliError } from './errors.js';

function usageError(fn: () => unknown): CliError {
  try {
    fn();
  } catch (error) {
    if (isCliError(error)) return error;
    throw error;
  }
  throw new Error('expected a CliError');
}

describe('parseTestArgs', () => {
  it('returns only the flags that were given, and the filters', () => {
    expect(parseTestArgs([])).toEqual({ filters: [], help: false });
    expect(
      parseTestArgs([
        'cart',
        '--workers',
        '2',
        '--retries=1',
        '--timeout',
        '0',
        '--shard',
        '2/4',
        '--reporter',
        'list, junit,list',
        '--forbid-only',
        '-c',
        'e2e/prism.config.ts',
        'checkout/',
      ]),
    ).toEqual({
      config: 'e2e/prism.config.ts',
      workers: 2,
      retries: 1,
      timeoutMs: 0,
      shard: { current: 2, total: 4 },
      reporters: ['list', 'junit'],
      forbidOnly: true,
      filters: ['cart', 'checkout/'],
      help: false,
    });
  });

  it('knows the short flags and --help', () => {
    expect(parseTestArgs(['-j', '3', '-h'])).toEqual({ workers: 3, filters: [], help: true });
  });

  it('treats everything after -- as filters', () => {
    expect(parseTestArgs(['--', '--weird-name']).filters).toEqual(['--weird-name']);
  });

  it.each([
    [['--workers', '0'], 'Option --workers must be a whole number >= 1, but got "0". Use --workers 1'],
    [['--workers', '1.5'], 'Option --workers must be a whole number >= 1, but got "1.5".'],
    [['--retries=-1'],'Option --retries must be a whole number >= 0, but got "-1".'],
    [['--timeout', '5s'], 'Option --timeout must be a whole number >= 0, but got "5s".'],
    [['--shard', '3/2'], 'Option --shard must be "i/n" with 1 <= i <= n, for example --shard 2/4, but got "3/2".'],
    [['--shard', '0/2'], 'but got "0/2"'],
    [['--shard', 'two'], 'but got "two"'],
    [['--reporter', 'xml'], 'Option --reporter accepts list, junit, html (comma-separated), but got "xml".'],
    [['--reporter', ','], 'Option --reporter needs at least one name'],
    [['--config', ''], 'Option --config needs a file path'],
    [['--workers'], 'Option --workers needs a value.'],
    [['--forbid-only=yes'], "--forbid-only' does not take an argument"],
    [['--nope'], 'Unknown option --nope for prism test.'],
  ])('rejects %j', (argv, message) => {
    const error = usageError(() => parseTestArgs(argv));
    expect(error.kind).toBe('usage');
    expect(error.message).toContain(message);
    expect(error.message).toContain('Run "prism test --help" for usage.');
  });

  it('explains that --grep is not there yet', () => {
    const error = usageError(() => parseTestArgs(['--grep', 'login']));
    expect(error.message).toContain('Unknown option --grep for prism test.');
    expect(error.message).toContain('filter by file path with positional arguments');
  });
});

describe('parseShard', () => {
  it('accepts i/n with spaces', () => {
    expect(parseShard(' 1 / 1 ')).toEqual({ current: 1, total: 1 });
  });
});

describe('parseDoctorArgs', () => {
  it('parses --json and --require', () => {
    expect(parseDoctorArgs([])).toEqual({ json: false, require: [], help: false });
    expect(parseDoctorArgs(['--json', '--require', 'web, android,web'])).toEqual({
      json: true,
      require: ['web', 'android'],
      help: false,
    });
  });

  it.each([
    [['--require', 'windows'], 'Option --require accepts web, android, ios, but got "windows".'],
    [['--require', ''], 'Option --require needs a list of areas'],
    [['extra'], 'prism doctor takes no arguments, but got "extra".'],
    [['--fix'], 'Unknown option --fix for prism doctor.'],
  ])('rejects %j', (argv, message) => {
    const error = usageError(() => parseDoctorArgs(argv));
    expect(error.message).toContain(message);
    expect(error.message).toContain('Run "prism doctor --help" for usage.');
  });
});
