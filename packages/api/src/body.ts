import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';

import type { FormFields, MultipartFields, MultipartFile, StreamBody } from './types.js';
import { encodeParams } from './url.js';

/** @internal Thrown by a streamed request body; the transport maps it to `REQUEST_BODY`. */
export class RequestBodyError extends Error {
  override name = 'RequestBodyError';
}

/**
 * Encodes an `application/x-www-form-urlencoded` body.
 *
 * @internal
 */
export function encodeForm(fields: FormFields): Buffer {
  return Buffer.from(encodeParams(fields), 'utf8');
}

type StreamSource = Exclude<MultipartFile['data'], Uint8Array>;

/** A file part whose content is streamed. */
interface StreamSegment {
  source: StreamSource;
  size: number | undefined;
  label: string;
}

type Segment = Buffer | StreamSegment;

const CRLF = Buffer.from('\r\n');
// RFC 2046 allows up to 70 characters; 24 random hex characters give 96 bits.
const BOUNDARY_PREFIX = '----PrismFormBoundary';
const MAX_BOUNDARY_TRIES = 8;

function isFile(value: unknown): value is MultipartFile {
  return typeof value === 'object' && value !== null && 'data' in value;
}

function toBuffer(data: Uint8Array): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Escapes a name or file name for a `content-disposition` parameter the way
 * browsers do (WHATWG HTML, multipart/form-data encoding): `"`, CR and LF are
 * percent-encoded so a name cannot end the parameter or inject a header.
 */
function escapeParam(value: string): string {
  return value.replace(/["\r\n]/g, (c) => (c === '"' ? '%22' : c === '\r' ? '%0D' : '%0A'));
}

function checkContentType(type: string, field: string): string {
  if (/[\r\n]/.test(type)) {
    throw new TypeError(
      `The content type of multipart field "${field}" contains a line break, which would inject a header.`,
    );
  }
  return type;
}

function checkSize(size: number | undefined, field: string): number | undefined {
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) {
    throw new RangeError(
      `The size of multipart field "${field}" must be an integer >= 0, but got ${String(size)}.`,
    );
  }
  return size;
}

interface Part {
  name: string;
  value: string | MultipartFile;
}

function collectParts(fields: MultipartFields): Part[] {
  const parts: Part[] = [];
  for (const [name, raw] of Object.entries(fields)) {
    if (raw === null || raw === undefined) {
      continue;
    }
    const values = Array.isArray(raw)
      ? (raw as readonly (string | number | boolean | MultipartFile)[])
      : [raw as string | number | boolean | MultipartFile];
    for (const value of values) {
      parts.push({ name, value: isFile(value) ? value : String(value) });
    }
  }
  return parts;
}

function newBoundary(): string {
  return `${BOUNDARY_PREFIX}${randomBytes(12).toString('hex')}`;
}

/**
 * Builds the segments of a multipart body. Buffered content (text fields,
 * byte files) is checked for the boundary; a new random boundary is drawn on
 * a collision. Streamed content cannot be checked in advance, but a 96-bit
 * random boundary makes a collision negligible.
 */
function buildSegments(
  parts: readonly Part[],
  makeBoundary: () => string,
): { boundary: string; segments: Segment[] } {
  for (let attempt = 0; attempt < MAX_BOUNDARY_TRIES; attempt++) {
    const boundary = makeBoundary();
    const marker = Buffer.from(`--${boundary}`, 'latin1');
    const segments: Segment[] = [];
    let collision = false;
    for (const { name, value } of parts) {
      let head = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeParam(name)}"`;
      if (typeof value === 'string') {
        const content = Buffer.from(value, 'utf8');
        if (content.includes(marker)) {
          collision = true;
          break;
        }
        segments.push(Buffer.from(`${head}\r\n\r\n`, 'utf8'), content, CRLF);
        continue;
      }
      const filename = escapeParam(value.filename ?? 'blob');
      const contentType = checkContentType(value.contentType ?? 'application/octet-stream', name);
      head += `; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`;
      segments.push(Buffer.from(head, 'utf8'));
      if (value.data instanceof Uint8Array) {
        const content = toBuffer(value.data);
        if (content.includes(marker)) {
          collision = true;
          break;
        }
        segments.push(content);
      } else {
        segments.push({
          source: value.data,
          size: checkSize(value.size, name),
          label: `multipart field "${name}" (file "${value.filename ?? 'blob'}")`,
        });
      }
      segments.push(CRLF);
    }
    if (!collision) {
      segments.push(Buffer.from(`--${boundary}--\r\n`, 'latin1'));
      return { boundary, segments };
    }
  }
  throw new Error(
    `Could not find a multipart boundary absent from the body after ${MAX_BOUNDARY_TRIES} random tries.`,
  );
}

/** A multipart body with at least one streamed file. */
class MultipartStream implements StreamBody {
  readonly length: number | undefined;
  readonly replayable: boolean;
  readonly #segments: readonly Segment[];
  #opened = false;

  constructor(segments: readonly Segment[]) {
    this.#segments = segments;
    let length: number | undefined = 0;
    let replayable = true;
    for (const segment of segments) {
      if (Buffer.isBuffer(segment)) {
        if (length !== undefined) length += segment.length;
      } else {
        length =
          segment.size === undefined || length === undefined ? undefined : length + segment.size;
        if (typeof segment.source !== 'function') replayable = false;
      }
    }
    this.length = length;
    this.replayable = replayable;
  }

  open(): Readable {
    if (this.#opened && !this.replayable) {
      throw new RequestBodyError(
        'The multipart body contains a stream that can be read only once, but the request had to be ' +
          'sent again (a 307/308 redirect or a re-send on a new connection). Pass a function that ' +
          'opens a new stream instead, for example `data: () => createReadStream(path)`.',
      );
    }
    this.#opened = true;
    return Readable.from(generate(this.#segments), { objectMode: false });
  }

  toJSON(): unknown {
    return { type: 'multipart stream', length: this.length };
  }
}

async function* generate(segments: readonly Segment[]): AsyncGenerator<Buffer> {
  for (const segment of segments) {
    if (Buffer.isBuffer(segment)) {
      yield segment;
      continue;
    }
    const stream = typeof segment.source === 'function' ? segment.source() : segment.source;
    let read = 0;
    // `for await` destroys the source stream when the consumer stops early.
    for await (const chunk of stream as AsyncIterable<Buffer | string>) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      read += bytes.length;
      if (segment.size !== undefined && read > segment.size) {
        throw new RequestBodyError(
          `The stream of ${segment.label} delivered more than its declared size of ${segment.size} bytes.`,
        );
      }
      yield bytes;
    }
    if (segment.size !== undefined && read !== segment.size) {
      throw new RequestBodyError(
        `The stream of ${segment.label} delivered ${read} bytes, but its declared size is ${segment.size}.`,
      );
    }
  }
}

/**
 * Encodes a `multipart/form-data` body. Returns a `Buffer` when every part is
 * in memory and a {@link StreamBody} when a file is a stream, together with
 * the content type that carries the boundary. `makeBoundary` is replaceable
 * for tests.
 *
 * @internal
 */
export function encodeMultipart(
  fields: MultipartFields,
  makeBoundary: () => string = newBoundary,
): {
  body: Buffer | StreamBody;
  contentType: string;
} {
  const { boundary, segments } = buildSegments(collectParts(fields), makeBoundary);
  const contentType = `multipart/form-data; boundary=${boundary}`;
  if (segments.every((segment) => Buffer.isBuffer(segment))) {
    return { body: Buffer.concat(segments as Buffer[]), contentType };
  }
  return { body: new MultipartStream(segments), contentType };
}
