import { describe, expect, it } from 'vitest';

import { formatLifecycleSummary } from './emulator-check.js';

describe('formatLifecycleSummary', () => {
  it('shows each step and the overall result, escaping table characters', () => {
    const text = formatLifecycleSummary([
      { name: 'create', ok: true, ms: 1234, detail: 'prism-ci: API 34' },
      { name: 'boot (headless, cold)', ok: false, ms: 60_000, detail: 'exited | early\nPANIC' },
    ]);
    expect(text).toContain('### Emulator lifecycle (P1-36): FAIL');
    expect(text).toContain('| create | pass | 1.2 s | prism-ci: API 34 |');
    expect(text).toContain(
      '| boot (headless, cold) | **FAIL** | 60.0 s | exited \\| early PANIC |',
    );
    expect(formatLifecycleSummary([{ name: 'a', ok: true, ms: 0, detail: '' }])).toContain(
      ': pass',
    );
  });
});
