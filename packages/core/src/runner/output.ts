import type { SecretRegistry } from '../secrets.js';

/**
 * Masks a stream that arrives in chunks (runner.md §7). A secret can be split
 * across two writes (`"hunt"` then `"er2"`), so each chunk is masked together
 * with what was held back before it, and the last `maxLength - 1` characters
 * are held back again: no prefix of a secret that the next chunk could
 * complete ever leaves the buffer unmasked. With no secrets nothing is held
 * back. The last character emitted is remembered and given to the masking of
 * what follows, so a cookie pair at the start of the held-back text is known
 * to be whole or not (`x` emitted, then `sid=7` held back, is `xsid=7`, not
 * the cookie). `flush()` releases the rest, for example when a test ends, and
 * forgets that character.
 */
export class MaskingBuffer {
  private pending = '';
  /** The last character emitted, `''` before any. */
  private before = '';
  private readonly secrets: SecretRegistry;

  constructor(secrets: SecretRegistry) {
    this.secrets = secrets;
  }

  /** Adds `text` and returns what can be emitted now, masked (maybe `''`). */
  push(text: string): string {
    const masked = this.secrets.mask(this.pending + text, true, this.before);
    const keep = Math.min(masked.length, Math.max(0, this.secrets.maxLength - 1));
    this.pending = masked.slice(masked.length - keep);
    return this.emit(masked.slice(0, masked.length - keep));
  }

  /**
   * Returns everything held back, masked, and empties the buffer. What comes
   * next starts a new piece of text (the runner flushes when output moves to
   * another test), so no character is remembered before it.
   */
  flush(): string {
    const out = this.secrets.mask(this.pending, false, this.before);
    this.pending = '';
    this.before = '';
    return out;
  }

  private emit(text: string): string {
    if (text !== '') this.before = text.charAt(text.length - 1);
    return text;
  }
}

/**
 * Appends `text` to a bounded tail of a stream (kept for crash reports). The
 * text is masked *before* trimming, and after trimming the first, partial
 * line is dropped, so a secret cut in half by the trim cannot leave a
 * recognisable fragment.
 */
export function appendTail(
  tail: string,
  text: string,
  max: number,
  secrets: SecretRegistry,
): string {
  const all = secrets.mask(tail + text);
  if (all.length <= max) return all;
  const cut = all.slice(all.length - max);
  const newline = cut.indexOf('\n');
  return newline < 0 ? '' : cut.slice(newline + 1);
}
