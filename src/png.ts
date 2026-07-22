/**
 * Minimal, dependency-free PNG encoder (8-bit RGBA, non-interlaced).
 *
 * WHY THIS EXISTS: the mask contract requires the exported PNG to be a STRAIGHT
 * (non-premultiplied) RGBA image where the R/G/B payload survives even where
 * A = 0 (the water / ice / shine we need to animate live). A 2D <canvas>
 * toBlob()/toDataURL() cannot do this: canvas backing stores are premultiplied,
 * so any pixel with alpha 0 comes back with RGB = 0 - which would wipe exactly
 * the channels the shader reads. So we encode the raw bytes ourselves.
 *
 * The DEFLATE stream uses STORED (uncompressed) blocks. That keeps the encoder
 * tiny and exact; the resulting file is large (~6 MB for 1536x1024) but this is
 * an internal dev tool, not a shipped asset, so size is irrelevant.
 */

// ---- CRC32 (PNG chunk checksum) -------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---- Adler32 (zlib checksum) ----------------------------------------------
function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

/** Wrap raw bytes in a zlib stream using STORED (uncompressed) DEFLATE blocks. */
function zlibStore(data: Uint8Array): Uint8Array {
  const MAX = 65535;
  const nBlocks = Math.max(1, Math.ceil(data.length / MAX));
  // 2 header bytes + per-block (1 + 2 + 2) + data + 4 adler bytes
  const out = new Uint8Array(2 + nBlocks * 5 + data.length + 4);
  let p = 0;
  out[p++] = 0x78; // CMF: deflate, 32K window
  out[p++] = 0x01; // FLG: no dict, fastest
  let offset = 0;
  for (let b = 0; b < nBlocks; b++) {
    const len = Math.min(MAX, data.length - offset);
    const final = b === nBlocks - 1 ? 1 : 0;
    out[p++] = final; // BFINAL + BTYPE=00 (stored)
    out[p++] = len & 0xff;
    out[p++] = (len >>> 8) & 0xff;
    out[p++] = ~len & 0xff;
    out[p++] = (~len >>> 8) & 0xff;
    out.set(data.subarray(offset, offset + len), p);
    p += len;
    offset += len;
  }
  const adler = adler32(data);
  out[p++] = (adler >>> 24) & 0xff;
  out[p++] = (adler >>> 16) & 0xff;
  out[p++] = (adler >>> 8) & 0xff;
  out[p++] = adler & 0xff;
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  dv.setUint32(8 + data.length, crc);
  return out;
}

/**
 * Encode a top-down RGBA byte buffer (length = w*h*4) into a PNG Blob.
 * No premultiply is applied - bytes are written exactly as given.
 */
export function encodeRGBAtoPNG(width: number, height: number, rgba: Uint8Array): Blob {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, width);
  idv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // Filtered scanlines: one filter byte (0 = none) + raw row.
  const rowBytes = width * 4;
  const raw = new Uint8Array(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    const src = y * rowBytes;
    const dst = y * (rowBytes + 1);
    raw[dst] = 0;
    raw.set(rgba.subarray(src, src + rowBytes), dst + 1);
  }

  const idat = zlibStore(raw);

  const parts = [
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array(0)),
  ];
  return new Blob(parts as BlobPart[], { type: 'image/png' });
}
