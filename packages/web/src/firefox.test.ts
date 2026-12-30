import { describe, expect, it } from 'vitest';

import { firefox } from './firefox.js';

describe('firefox.launch failures', () => {
  it('names the launch step that failed and how the process exited', async () => {
    // Node stands in for a broken Firefox: it rejects Firefox's options and exits at once,
    // before any WebDriver BiDi endpoint is printed.
    const err = await firefox
      .launch({ executablePath: process.execPath, headless: true, timeoutMs: 20_000 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'app-not-running',
      details: {
        executablePath: process.execPath,
        step: 'waiting for Firefox to open its WebDriver BiDi port',
        exit: { signal: null },
      },
    });
    const message = (err as Error).message;
    expect(message).toContain('while waiting for Firefox to open its WebDriver BiDi port');
    expect(message).toMatch(/\d+ ms after the start/);
    expect(message).toMatch(/It exited with code [1-9]\d*\./);
  }, 30_000);
});
