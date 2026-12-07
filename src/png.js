// PNG: a tiny RGB raster, a built-in bitmap font for timecodes, and a PNG encoder. Node built-ins only (the installed
// ffmpeg has no drawtext filter, so the contact sheet is composed and encoded here).
//
//   createImage(width, height, rgb)        -> { width, height, data }: data is width*height*3 bytes of RGB, row by row,
//                                             filled with `rgb` ([r, g, b], 0..255)
//   fillRect(image, x, y, w, h, rgb)       fill a rectangle, clipped to `image`
//   blit(image, src, x, y)                copy `src` (an image of the same shape) into `image` with its top-left at
//                                             x,y; anything outside `image` is clipped
//   textWidth(text, scale), FONT_HEIGHT    the size of `text` drawn at `scale` (FONT_HEIGHT * scale tall)
//   drawText(image, text, x, y, scale, rgb) draw `text` (digits, ':' and ' ') with its top-left at x,y, each font
//                                             pixel a scale x scale square; clipped to `image`
//   encodePng(image)                       -> Promise<Buffer>: an 8-bit truecolour PNG of `image`
//
// This module exports no `routes`, so the router imports it and mounts nothing from it.
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const deflate = promisify(zlib.deflate);

/* ---- raster ---- */

export function createImage(width, height, rgb = [0, 0, 0]) {
  if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0)) {
    throw new Error(`createImage: bad size ${width}x${height}`);
  }
  const data = Buffer.alloc(width * height * 3);
  const [r, g, b] = rgb;
  if (r || g || b) {
    data[0] = r; data[1] = g; data[2] = b;
    // Double the filled prefix until the buffer is full.
    for (let filled = 3; filled < data.length; filled *= 2) data.copy(data, filled, 0, Math.min(filled, data.length - filled));
  }
  return { width, height, data };
}

/** Fill the rectangle x,y,w,h of `image` with `rgb`, clipped to the image. */
export function fillRect(image, x, y, w, h, rgb) {
  const x0 = Math.max(0, x), y0 = Math.max(0, y);
  const x1 = Math.min(image.width, x + w), y1 = Math.min(image.height, y + h);
  if (x0 >= x1 || y0 >= y1) return;
  const [r, g, b] = rgb;
  const d = image.data;
  for (let row = y0; row < y1; row++) {
    for (let o = (row * image.width + x0) * 3, end = (row * image.width + x1) * 3; o < end; o += 3) {
      d[o] = r; d[o + 1] = g; d[o + 2] = b;
    }
  }
}

export function blit(image, src, x, y) {
  if (src.data.length !== src.width * src.height * 3) throw new Error('blit: source is not width*height RGB');
  const sx0 = Math.max(0, -x), sy0 = Math.max(0, -y);
  const sx1 = Math.min(src.width, image.width - x), sy1 = Math.min(src.height, image.height - y);
  if (sx0 >= sx1 || sy0 >= sy1) return;
  for (let row = sy0; row < sy1; row++) {
    src.data.copy(image.data, ((y + row) * image.width + x + sx0) * 3, (row * src.width + sx0) * 3, (row * src.width + sx1) * 3);
  }
}

/* ---- font: 5x7 digits, a 2x7 colon ---- */

export const FONT_HEIGHT = 7;
const SPACING = 1; // blank font pixels between glyphs

const GLYPHS = Object.fromEntries(
  Object.entries({
    0: ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
    1: ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
    2: ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
    3: ['#####', '...#.', '..#..', '...#.', '....#', '#...#', '.###.'],
    4: ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
    5: ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
    6: ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.'],
    7: ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
    8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
    9: ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
    ':': ['..', '##', '##', '..', '##', '##', '..'],
    ' ': ['...', '...', '...', '...', '...', '...', '...'],
  }).map(([ch, rows]) => [ch, { width: rows[0].length, rows }]),
);
const UNKNOWN = GLYPHS[' '];
const glyph = (ch) => GLYPHS[ch] || UNKNOWN;

/** Width in pixels of `text` drawn at `scale` (no trailing spacing). */
export function textWidth(text, scale = 1) {
  let w = 0;
  for (const ch of text) w += glyph(ch).width + SPACING;
  return Math.max(0, w - SPACING) * scale;
}

export function drawText(image, text, x, y, scale, rgb) {
  let penX = x;
  for (const ch of text) {
    const g = glyph(ch);
    for (let row = 0; row < FONT_HEIGHT; row++) {
      for (let col = 0; col < g.width; col++) {
        if (g.rows[row][col] === '#') fillRect(image, penX + col * scale, y + row * scale, scale, scale, rgb);
      }
    }
    penX += (g.width + SPACING) * scale;
  }
}

/* ---- PNG ---- */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

/** CRC-32 (ISO 3309, as PNG uses) of `bufs`, in order. */
export function crc32(...bufs) {
  let c = 0xffffffff;
  for (const buf of bufs) for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** One chunk: length, type, data, CRC of type + data. */
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(head.subarray(4), data), 0);
  return Buffer.concat([head, data, tail]);
}

export async function encodePng(image) {
  const { width, height, data } = image;
  const stride = width * 3;
  if (data.length !== stride * height) throw new Error('encodePng: data is not width*height RGB');

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter method 0
  ihdr[12] = 0; // no interlace

  // Each scanline is a filter-type byte and the row. Filter 1 (Sub: each byte minus the one a pixel to its left) turns
  // the sheet's large flat areas into runs of zeros, which deflate packs tightly.
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const src = y * stride;
    const dst = y * (stride + 1);
    raw[dst] = 1;
    for (let i = 0; i < 3 && i < stride; i++) raw[dst + 1 + i] = data[src + i];
    for (let i = 3; i < stride; i++) raw[dst + 1 + i] = (data[src + i] - data[src + i - 3]) & 0xff;
  }
  const idat = await deflate(raw, { level: 6 });

  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
