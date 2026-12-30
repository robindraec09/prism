/**
 * Request and response helpers of the reference API server (P1-47). Node built-ins only.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Largest request body the server reads (bytes). Bigger bodies get `413`. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

/** A request body that went over {@link MAX_BODY_BYTES}. */
export class BodyTooLargeError extends Error {
  constructor() {
    super(`Request body is larger than ${MAX_BODY_BYTES} bytes.`);
    this.name = 'BodyTooLargeError';
  }
}

/** Reads the whole request body, up to {@link MAX_BODY_BYTES}. */
export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.removeAllListeners('data');
        req.resume();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Sends `value` as JSON with `status`. */
export function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string | string[]> = {},
): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
  });
  res.end(body);
}

/**
 * Sends a JSON error body `{ error, message }`, the shape every REST error of the server has
 * (`components.schemas.Error` in `openapi.json`).
 */
export function sendError(
  res: ServerResponse,
  status: number,
  error: string,
  message: string,
  headers: Record<string, string | string[]> = {},
): void {
  sendJson(res, status, { error, message }, headers);
}

/** The media type of a `content-type` header, lower-cased, without parameters. */
export function mediaType(header: string | undefined): string {
  return (header ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

/** A parameter of a `content-type` header, for example `boundary`. */
export function mediaTypeParam(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';').slice(1)) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim().toLowerCase() !== name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

/** Fields of a form or query: one value, or an array when the name repeats. */
export type Fields = Record<string, string | string[]>;

/** Collects `URLSearchParams` into {@link Fields}. */
export function toFields(params: URLSearchParams): Fields {
  const out: Fields = {};
  for (const [name, value] of params) {
    const seen = out[name];
    if (seen === undefined) out[name] = value;
    else if (Array.isArray(seen)) seen.push(value);
    else out[name] = [seen, value];
  }
  return out;
}

/** One part of a `multipart/form-data` body. */
export interface MultipartPart {
  name: string;
  filename: string | undefined;
  contentType: string | undefined;
  data: Buffer;
}

/** A `multipart/form-data` body the server cannot read. */
export class MultipartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MultipartError';
  }
}

/** Reads a `content-disposition` parameter, with the `%22`, `%0D`, `%0A` escapes browsers use. */
function dispositionParam(header: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|;)\\s*${name}="((?:[^"\\\\]|\\\\.)*)"`, 'i').exec(header);
  if (match?.[1] === undefined) return undefined;
  return match[1].replace(/%22/g, '"').replace(/%0D/g, '\r').replace(/%0A/g, '\n');
}

/**
 * Parses a `multipart/form-data` body held in memory (RFC 7578). Part headers are read as
 * UTF-8; only `content-disposition` and `content-type` are used.
 */
export function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
  if (boundary === '' || boundary.length > 70) {
    throw new MultipartError('The multipart boundary is missing or longer than 70 characters.');
  }
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: MultipartPart[] = [];
  let pos = body.indexOf(delimiter);
  if (pos === -1) throw new MultipartError('The body does not contain the multipart boundary.');
  for (;;) {
    pos += delimiter.length;
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) return parts; // closing "--"
    if (body[pos] !== 0x0d || body[pos + 1] !== 0x0a) {
      throw new MultipartError('A multipart boundary is not followed by CRLF.');
    }
    pos += 2;
    const headerEnd = body.indexOf('\r\n\r\n', pos);
    if (headerEnd === -1) throw new MultipartError('A multipart part has no end of headers.');
    const headers = new Map<string, string>();
    for (const line of body.subarray(pos, headerEnd).toString('utf8').split('\r\n')) {
      const colon = line.indexOf(':');
      if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1));
    }
    const next = body.indexOf(Buffer.concat([Buffer.from('\r\n'), delimiter]), headerEnd + 4);
    if (next === -1) throw new MultipartError('A multipart part is not terminated.');
    const disposition = headers.get('content-disposition') ?? '';
    const name = dispositionParam(disposition, 'name');
    if (name === undefined || !/^\s*form-data/i.test(disposition)) {
      throw new MultipartError('A multipart part has no `content-disposition: form-data; name`.');
    }
    parts.push({
      name,
      filename: dispositionParam(disposition, 'filename'),
      contentType: headers.get('content-type')?.trim(),
      data: body.subarray(headerEnd + 4, next),
    });
    pos = next + 2;
  }
}

/** Parses the `cookie` request header. */
export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of (header ?? '').split(';')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (!out.has(name)) out.set(name, pair.slice(eq + 1).trim());
  }
  return out;
}

/** The first value of a request header. */
export function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}
