// Intrinsic dimensions only; never infer an image's ratio from its filename.
export function imageDimensions(b) {
  if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && /^GIF8[79]a/.test(b.toString('ascii', 0, 6))) return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const kind = b.toString('ascii', 12, 16);
    if (kind === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L' && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    let orientation = 1;
    while (i + 4 < b.length) {
      if (b[i++] !== 0xff) continue;
      while (b[i] === 0xff) i++;
      const marker = b[i++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = b.readUInt16BE(i);
      if (length < 2 || i + length > b.length) break;
      if (marker === 0xe1 && b.toString('ascii', i + 2, i + 8) === 'Exif\0\0') {
        const start = i + 8, end = i + length;
        if (start + 8 <= end) {
          const little = b.toString('ascii', start, start + 2) === 'II';
          const read16 = p => little ? b.readUInt16LE(p) : b.readUInt16BE(p);
          const read32 = p => little ? b.readUInt32LE(p) : b.readUInt32BE(p);
          const ifd = start + read32(start + 4);
          if (ifd >= start && ifd + 2 <= end) {
            for (let n = 0; n < read16(ifd); n++) {
              const entry = ifd + 2 + n * 12;
              if (entry + 12 > end) break;
              if (read16(entry) === 0x112 && read16(entry + 2) === 3 && read32(entry + 4) === 1) orientation = read16(entry + 8);
            }
          }
        }
      }
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        if (length < 7) return null;
        const width = b.readUInt16BE(i + 5), height = b.readUInt16BE(i + 3);
        return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
      }
      i += length;
    }
  }
  return null;
}
