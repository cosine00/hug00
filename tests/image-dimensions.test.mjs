import test from 'node:test';
import assert from 'node:assert/strict';
import { imageDimensions } from '../scripts/lib/image-dimensions.mjs';

test('PNG and GIF expose intrinsic sizes', () => {
  const png = Buffer.alloc(24); png.set([137, 80, 78, 71, 13, 10, 26, 10]); png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
  assert.deepEqual(imageDimensions(png), { width: 640, height: 480 });
  const gif = Buffer.alloc(10); gif.write('GIF89a'); gif.writeUInt16LE(23, 6); gif.writeUInt16LE(31, 8);
  assert.deepEqual(imageDimensions(gif), { width: 23, height: 31 });
});
test('WebP extended, lossy and lossless headers', () => {
  for (const format of ['VP8X', 'VP8 ', 'VP8L']) {
    const b = Buffer.alloc(30); b.write('RIFF'); b.write('WEBP', 8); b.write(format, 12);
    if (format === 'VP8X') { b.writeUIntLE(639, 24, 3); b.writeUIntLE(479, 27, 3); }
    else if (format === 'VP8 ') { b.set([0x9d, 0x01, 0x2a], 23); b.writeUInt16LE(640, 26); b.writeUInt16LE(480, 28); }
    else { b[20] = 0x2f; b.writeUInt32LE(639 | (479 << 14), 21); }
    assert.deepEqual(imageDimensions(b), { width: 640, height: 480 });
  }
});
test('JPEG rotation uses the displayed orientation', () => {
  const exif = Buffer.alloc(36); exif.set([0xff, 0xe1, 0, 34]); exif.write('Exif\0\0', 4); exif.write('II', 10);
  exif.writeUInt16LE(42, 12); exif.writeUInt32LE(8, 14); exif.writeUInt16LE(1, 18);
  exif.writeUInt16LE(0x112, 20); exif.writeUInt16LE(3, 22); exif.writeUInt32LE(1, 24); exif.writeUInt16LE(6, 28);
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, 1, 0xe0, 2, 0x80, 1, 1, 0x11, 0]);
  assert.deepEqual(imageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8]), exif, sof])), { width: 480, height: 640 });
});
test('unknown or truncated files do not acquire invented dimensions', () => {
  for (const b of [Buffer.alloc(0), Buffer.from('not an image'), Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 50])]) assert.equal(imageDimensions(b), null);
});
