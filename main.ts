// png-squeeze-01-run-20261127 entry point: /input/<id>/image.png ->
// decode -> run() in solve.js -> /output/<id>/image.png. IO only; all
// compression lives in solve.js. Runs under `node main.ts` (node 22);
// written as plain JavaScript so type stripping accepts it as-is.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { run } from './solve.js';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode a PNG (8-bit, non-interlaced, colour types 0/2/3/4/6) to RGBA.
// Fully transparent pixels keep their exact RGB, as the checker compares
// all four channels.
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
      };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!(header.colourType in CHANNELS)) throw new Error('unsupported colour type');
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (header === null) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  let total = 0;
  for (const d of idat) total += d.length;
  const compressed = new Uint8Array(total);
  let off = 0;
  for (const d of idat) { compressed.set(d, off); off += d.length; }
  const raw = inflateSync(compressed);
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? out[i - ch] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= ch ? prev[i - ch] : 0;
      let v = row[i];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paeth(a, b, c)) & 255;
      else if (f !== 0) throw new Error('bad filter type');
      out[i] = v;
    }
    prev = out;
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, d += 4) {
    if (colourType === 6) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = samples[s + 3]; s += 4;
    } else if (colourType === 2) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255; s += 3;
      if (trns !== null) {
        const kr = (trns[0] << 8) | trns[1];
        const kg = (trns[2] << 8) | trns[3];
        const kb = (trns[4] << 8) | trns[5];
        if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
      }
    } else if (colourType === 0) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s]; rgba[d + 2] = samples[s]; rgba[d + 3] = 255; s += 1;
      if (trns !== null) {
        const kg = (trns[0] << 8) | trns[1];
        if (rgba[d] === kg) rgba[d + 3] = 0;
      }
    } else if (colourType === 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s]; rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; s += 2;
    } else {
      const idx = samples[s]; s += 1;
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

const ids = readdirSync(I).sort();
for (const id of ids) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), await run(image));
}
