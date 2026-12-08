import type { Transform } from 'node:stream';
import zlib from 'node:zlib';

type DecoderFactory = () => Transform;

// zstd arrived in Node 23.8 and 22.15; older versions and @types/node 22.10 do not have it.
const createZstd = (zlib as unknown as { createZstdDecompress?: DecoderFactory })
  .createZstdDecompress;

/**
 * Codings the engine can decode, in the order sent in `accept-encoding`.
 *
 * @internal
 */
export const SUPPORTED_CODINGS: readonly string[] =
  createZstd === undefined ? ['gzip', 'deflate', 'br'] : ['gzip', 'deflate', 'br', 'zstd'];

/**
 * The `accept-encoding` value sent when decompression is on.
 *
 * @internal
 */
export const ACCEPT_ENCODING = SUPPORTED_CODINGS.join(', ');

/**
 * RFC 1950: compression method 8 in the low nibble of the first byte, and the
 * first two bytes as a big-endian number are a multiple of 31. With one byte
 * only, zlib is assumed (zlib then reports corrupt data if it is not).
 */
function hasZlibHeader(first: Buffer): boolean {
  const cmf = first[0];
  if (cmf === undefined || (cmf & 0x0f) !== 0x08) {
    return false;
  }
  const flg = first[1];
  return flg === undefined || (cmf * 256 + flg) % 31 === 0;
}

// Strict decoding (zlib's defaults): a truncated or corrupt body is an error, so a test
// notices a broken server instead of reading half a document.
function factory(coding: string, first: Buffer | undefined): DecoderFactory | undefined {
  switch (coding) {
    case 'gzip':
    case 'x-gzip':
      return () => zlib.createGunzip();
    case 'deflate':
      // HTTP "deflate" is zlib-wrapped (RFC 9110), but some servers send raw deflate.
      return first !== undefined && !hasZlibHeader(first)
        ? () => zlib.createInflateRaw()
        : () => zlib.createInflate();
    case 'br':
      return () => zlib.createBrotliDecompress();
    case 'zstd':
      return createZstd;
    default:
      return undefined;
  }
}

/**
 * Returns the codings to undo for a `content-encoding` header, in decoding
 * order (the last applied first), or `undefined` when there is nothing to do
 * or a coding is unknown (the body is then returned as received).
 *
 * @internal
 */
export function decodingsFor(header: string | undefined): string[] | undefined {
  if (header === undefined || header === '') {
    return undefined;
  }
  const codings: string[] = [];
  for (const part of header.split(',')) {
    const coding = part.trim().toLowerCase();
    if (coding === '' || coding === 'identity') {
      continue;
    }
    if (factory(coding, undefined) === undefined) {
      return undefined;
    }
    codings.unshift(coding);
  }
  return codings.length === 0 ? undefined : codings;
}

/**
 * Creates a chain of decoders for `codings`, piped together. `first` is the
 * first body chunk, used to tell zlib-wrapped from raw deflate. The caller
 * writes to the first decoder and reads from the last.
 *
 * @internal
 */
export function createDecoders(codings: readonly string[], first: Buffer): Transform[] {
  const decoders: Transform[] = [];
  for (const [i, coding] of codings.entries()) {
    const make = factory(coding, i === 0 ? first : undefined) as DecoderFactory;
    const decoder = make();
    const previous = decoders[decoders.length - 1];
    if (previous !== undefined) {
      previous.pipe(decoder);
    }
    decoders.push(decoder);
  }
  return decoders;
}
