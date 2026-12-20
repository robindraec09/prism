import type { SecretRegistry } from '../secrets.js';

/**
 * Masks a stream that arrives in chunks (runner.md §7). A secret can be split
 * across two writes (`"hunt"` then `"er2"`), so each chunk is masked together
 * with what was held back before it, and the last `maxLength - 1` characters
 * are held back again: no prefix of a secret that the next chunk could
 * complete ever leaves the buffer unmasked. With no secrets nothing is held
 * back. The last `maxLength` characters emitted are kept as context for the
 * masking of what follows, so a cookie pair at the start of the held-back
 * text is known to be whole or not (`x` emitted, then `sid=7` held back, is
 * `xsid=7`, not the cookie), and a pair cut by `flush()` after its `=`
 * (`note sid=`, flush, `7;`) is still masked. `flush()` releases the rest,
 * for example when a test ends; what follows it is masked as a new piece of
 * output too, so `sid=7` at its start is masked even after an `x`.
 */
export class MaskingBuffer {
  private pending = '';
  /** The end of what was emitted, `''` before anything. */
  private context = '';
  /** Whether `pending` starts a new piece of output (after a `flush()`). */
  private restart = false;
  private readonly secrets: SecretRegistry;

  constructor(secrets: SecretRegistry) {
    this.secrets = secrets;
  }

  /** Adds `text` and returns what can be emitted now, masked (maybe `''`). */
  push(text: string): string {
    const masked = this.secrets.mask(this.pending + text, {
      partial: true,
      before: this.context,
      restart: this.restart,
    });
    const keep = Math.min(masked.length, Math.max(0, this.secrets.maxLength - 1));
    this.pending = masked.slice(masked.length - keep);
    const out = masked.slice(0, masked.length - keep);
    if (out !== '') this.restart = false;
    return this.emit(out);
  }

  /** Returns everything held back, masked, and empties the buffer. */
  flush(): string {
    const out = this.secrets.mask(this.pending, { before: this.context, restart: this.restart });
    this.pending = '';
    this.restart = true;
    return this.emit(out);
  }

  private emit(text: string): string {
    if (text !== '') {
      const all = this.context + text;
      this.context = all.slice(Math.max(0, all.length - this.secrets.maxLength));
    }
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
