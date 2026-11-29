import { describe, expect, it } from 'vitest';

import { imageSize } from './image.js';

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function jpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8, // SOI
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00, // APP0 with 2 bytes of payload
    0xff,
    0xff, // fill byte
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x01,
    0,
    0,
    0,
  ]);
}

describe('imageSize', () => {
  it('reads PNG dimensions from IHDR', () => {
    expect(imageSize(png(1280, 720))).toEqual({ width: 1280, height: 720 });
  });

  it('reads JPEG dimensions from the start-of-frame marker, skipping other segments', () => {
    expect(imageSize(jpeg(2560, 1440))).toEqual({ width: 2560, height: 1440 });
  });

  it('works on a view into a larger buffer', () => {
    const big = new Uint8Array(100);
    big.set(png(3, 4), 50);
    expect(imageSize(big.subarray(50))).toEqual({ width: 3, height: 4 });
  });

  it('returns undefined for anything else', () => {
    expect(imageSize(new Uint8Array([1, 2, 3, 4]))).toBeUndefined();
    expect(imageSize(new Uint8Array([0xff, 0xd8, 0x00, 0x00, 0, 0, 0, 0, 0, 0]))).toBeUndefined();
  });
});
