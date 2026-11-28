// png-squeeze-01-run-20261127: lossless PNG minimiser for 1280x720 screenshots.
//
// Approach (all code written for this entry):
//   1. Analyse the image: opaque? grey? at most 256 colours?
//   2. Enumerate the lossless forms that can hold it: palette by count and by
//      luminance (transparent entries first, so tRNS stays short), grey /
//      grey+alpha / RGB / RGBA, with a tRNS key when one fully transparent
//      value is the only non-opaque colour.
//   3. For each form, try per-row filter choices (one fixed filter, the
//      minimum-sum heuristic, the fewest-distinct-pairs heuristic, and brute
//      force: each of the five filters weighed by zlib at level 4 after the
//      32 KiB written before the row). Screen every choice at zlib level 6
//      and keep the smallest, PLTE/tRNS chunk bytes included.
//   4. Encode the winner's filtered data four ways and keep the smallest
//      file: zlib level 9 (default and filtered strategies, plus level 6),
//      a chunked raw deflate with a fresh Huffman table every 256 KiB
//      (Z_SYNC_FLUSH boundaries), and an optimal-parsing deflate (longest
//      matches by hash chains, two-pass dynamic-programming parse, one
//      dynamic-Huffman block per 256 KiB segment).
// Deterministic: no clock, no randomness, no environment-dependent order;
// the same input always yields the same bytes.

import { deflateSync, createDeflateRaw } from 'node:zlib';

// ---------------------------------------------------------------- CRC / Adler

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ------------------------------------------------------------ PNG assembly

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function ascii(s) {
  return Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Wrap a raw deflate stream in a zlib container (0x78 0x9C header, adler32).
function zlibWrap(raw, uncompressed) {
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(uncompressed));
  return out;
}

// ------------------------------------------------------------ PNG filters

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Filter one row of `cur` samples against `prev` (null on the first row).
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ------------------------------------------------------------ image analysis

// A colour's key: r*2^24 + g*2^16 + b*2^8 + a (exact, fits in 32 bits).
const keyOf = (r, g, b, a) => r * 16777216 + g * 65536 + b * 256 + a;

// What the image holds: whether every pixel is opaque, whether every pixel
// is grey, and its colours (with counts) when there are at most 256.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const k = keyOf(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]);
      const c = counts.get(k);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(k, 1);
      } else counts.set(k, c + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((k) => ({
        rgba: [(k >>> 24) & 255, (k >>> 16) & 255, (k >>> 8) & 255, k & 255],
        key: k,
        count: counts.get(k),
      }));
  return { opaque, grey, colours };
}

// The one fully transparent value (grey sample, or RGB triple) the image
// may key by tRNS instead of an alpha channel: every pixel opaque or that
// exact value at alpha 0, and no opaque pixel of the same value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: the transparent
// ones first (by alpha), then by `order` (count or luminance).
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) indices[i] = index.get(keyOf(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]));
  return { plte, trns, indices };
}

// The forms the entry screens for an image: each
// {colourType, bpp, samples, plte, trns, filters}.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ------------------------------------------------------------ filter choice

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// How many distinct pairs of neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw data of an image of `samples` (height rows of width x bpp), each
// row behind its filter byte, by `choice`: a filter type (0-4) for every
// row, or 'minsum', 'pairs' or 'brute' per row (the lower type on a tie).
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner: its form, filter choice and filtered data, with the
// zlib level-6 stream of it and its weight (stream bytes plus PLTE/tRNS).
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, { level: 6, memLevel: 8, strategy: 0 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ------------------------------------------------- optimal-parsing deflate
//
// One dynamic-Huffman block per 256 KiB segment: longest matches by hash
// chains, then a two-pass dynamic-programming parse (fixed costs, then the
// true dynamic-Huffman costs), then the block. Length tables are the
// DEFLATE ones (29 length symbols: 277-280 span 16 lengths each, 281-284
// span 32, 285 is length 258 exactly).

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
function lenSymbol(len) {
  let s = 0;
  while (s < 28 && LEN_BASE[s + 1] <= len) s++;
  return s;
}
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function distSymbol(d) {
  let s = 0;
  while (s < 29 && DIST_BASE[s + 1] <= d) s++;
  return s;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, n) {
    this.acc |= (value << this.nbits) >>> 0;
    this.nbits += n;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 255); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeRev(code, n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | ((code >>> i) & 1);
    this.write(v, n);
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 255); this.acc = 0; this.nbits = 0; }
  }
  result() { return Uint8Array.from(this.bytes); }
}

// Length-limited Huffman lengths: heap-built tree, zlib-style overflow fix,
// then lengths reassigned by frequency (shortest to most frequent).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  let nodes = used.map((s) => ({ w: freq[s], sym: s, left: null, right: null }));
  nodes.sort((a, b) => a.w - b.w);
  while (nodes.length > 1) {
    const a = nodes.shift();
    const b = nodes.shift();
    const nn = { w: a.w + b.w, sym: -1, left: a, right: b };
    let i = 0;
    while (i < nodes.length && nodes[i].w < nn.w) i++;
    nodes.splice(i, 0, nn);
  }
  const depthOf = (node, d) => {
    if (node.sym >= 0) { lengths[node.sym] = d; return; }
    depthOf(node.left, d + 1);
    depthOf(node.right, d + 1);
  };
  depthOf(nodes[0], 0);
  const blCount = new Array(maxLen + 1).fill(0);
  let overflow = 0;
  for (const s of used) {
    if (lengths[s] > maxLen) { overflow++; lengths[s] = maxLen; }
    blCount[lengths[s]]++;
  }
  while (overflow > 0) {
    let m = maxLen - 1;
    while (m > 0 && blCount[m] === 0) m--;
    if (m === 0) break;
    blCount[m]--;
    blCount[m + 1] += 2;
    blCount[maxLen]--;
    overflow -= 2;
  }
  const sortedSyms = used.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let l = 1; l <= maxLen; l++) {
    for (let k = 0; k < blCount[l] && idx < sortedSyms.length; k++) lengths[sortedSyms[idx++]] = l;
  }
  while (idx < sortedSyms.length) lengths[sortedSyms[idx++]] = maxLen;
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Array(16).fill(0);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  let code = 0;
  const nextCode = new Array(16).fill(0);
  for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  for (let i = 0; i < n; i++) { const l = lengths[i]; if (l > 0) codes[i] = nextCode[l]++; }
  return codes;
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

// Longest match at every position of [segStart, segEnd), found once.
// Returns {matchLen, matchDist} (0 = no match). A 32 KiB lookback window
// before the segment is indexed too, so matches may cross a segment edge.
function findMatches(data, segStart, segEnd, maxChain) {
  const S = segEnd - segStart;
  const matchLen = new Int16Array(S);
  const matchDist = new Int32Array(S);
  const base = Math.max(0, segStart - 32768);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(segEnd - base).fill(-1);
  const d = data;
  const hashAt = (p) => (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK) >>> 0;
  for (let q = base; q < segStart; q++) {
    if (q + 2 >= d.length) break;
    const h = hashAt(q);
    prev[q - base] = head[h];
    head[h] = q;
  }
  for (let i = 0; i < S; i++) {
    const p = segStart + i;
    const maxLen = Math.min(258, segEnd - p);
    if (maxLen >= 3 && p + 2 < d.length) {
      const h = hashAt(p);
      let cand = head[h];
      let bestLen = 0;
      let bestDist = 0;
      let steps = 0;
      const limit = Math.max(0, p - 32768);
      let chainLimit = maxChain;
      while (cand >= limit && cand >= 0 && steps < chainLimit) {
        steps++;
        let len = 0;
        while (len + 4 <= maxLen) {
          const a = d[cand + len] | (d[cand + len + 1] << 8) | (d[cand + len + 2] << 16) | (d[cand + len + 3] << 24);
          const b = d[p + len] | (d[p + len + 1] << 8) | (d[p + len + 2] << 16) | (d[p + len + 3] << 24);
          if (a !== b) break;
          len += 4;
        }
        while (len < maxLen && d[cand + len] === d[p + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = p - cand;
          if (len >= maxLen) break;
          if (len >= 32) break;
          if (len >= 8) chainLimit = Math.min(chainLimit, maxChain >> 2);
        }
        cand = prev[cand - base];
      }
      if (bestLen >= 3) { matchLen[i] = bestLen; matchDist[i] = bestDist; }
    }
    if (p + 2 < d.length) {
      const h = hashAt(p);
      prev[p - base] = head[h];
      head[h] = p;
    }
  }
  return { matchLen, matchDist };
}

// Dynamic-programming optimal parse of one segment from cached matches.
// litCost/lenCost/distCost: per-symbol bit costs. A match of length L may
// be written with any length symbol whose range starts at or below L, so
// the DP also explores splitting a long match into shorter ones.
function parseSegment(data, segStart, segEnd, matchLen, matchDist, litCost, lenCost, distCost) {
  const S = segEnd - segStart;
  const cost = new Float64Array(S + 1).fill(Infinity);
  const choiceLen = new Int16Array(S + 1);
  const choiceDist = new Int32Array(S + 1);
  cost[0] = 0;
  for (let i = 0; i < S; i++) {
    const c = cost[i];
    if (!Number.isFinite(c)) continue;
    const p = segStart + i;
    const lc = c + litCost[data[p]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; choiceDist[i + 1] = 0; }
    const L = matchLen[i];
    if (L >= 3) {
      const D = matchDist[i];
      const ds = distSymbol(D);
      const dc = distCost[ds] + DIST_EXTRA[ds];
      for (let s = 0; s < 29; s++) {
        if (LEN_BASE[s] > L) break;
        const take = LEN_MAX[s] < L ? LEN_MAX[s] : L;
        const nc = c + lenCost[257 + s] + LEN_EXTRA[s] + dc;
        if (nc < cost[i + take]) { cost[i + take] = nc; choiceLen[i + take] = take; choiceDist[i + take] = D; }
      }
    }
  }
  const tokens = [];
  let i = S;
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) { tokens.push([0, data[segStart + i - 1], 0]); i -= 1; }
    else { tokens.push([1, l, choiceDist[i]]); i -= l; }
  }
  tokens.reverse();
  return tokens;
}

function fixedCosts() {
  const lit = new Float64Array(288);
  for (let i = 0; i < 288; i++) lit[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return { lit, dist: new Float64Array(32).fill(5) };
}

function countFreq(tokens) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (const t of tokens) {
    if (t[0] === 0) litFreq[t[1]]++;
    else { litFreq[257 + lenSymbol(t[1])]++; distFreq[distSymbol(t[2])]++; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

function lengthsFor(freq, maxLen) {
  return huffmanLengths(freq, maxLen);
}

function fixDistLengths(distLengths) {
  let used = 0;
  for (let i = 0; i < 32; i++) if (distLengths[i] > 0) used++;
  if (used === 0) { distLengths[0] = 1; distLengths[1] = 1; }
  else if (used === 1) {
    const only = distLengths.findIndex((l) => l > 0);
    distLengths[only] = 1;
    distLengths[only === 0 ? 1 : 0] = 1;
  }
  return distLengths;
}

function emitBlock(bw, tokens, litLengths, distLengths, isFinal) {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLengths[i]);
  const cl = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    if (v === 0) {
      let run = 0;
      while (i + run < seq.length && seq[i + run] === 0) run++;
      i += run;
      while (run >= 11) { const take = Math.min(run, 138); cl.push([18, 7, take - 11]); run -= take; }
      if (run >= 3) { cl.push([17, 3, run - 3]); run = 0; }
      while (run > 0) { cl.push([0, 0, 0]); run--; }
    } else {
      cl.push([v, 0, 0]);
      i++;
      let run = 0;
      while (i + run < seq.length && seq[i + run] === v) run++;
      i += run;
      while (run >= 3) { const take = Math.min(run, 6); cl.push([16, 2, take - 3]); run -= take; }
      while (run > 0) { cl.push([v, 0, 0]); run--; }
    }
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of cl) clFreq[s]++;
  const clLengths = lengthsFor(clFreq, 7);
  const clCodes = canonicalCodes(clLengths);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLengths[ORDER[hclen - 1]] === 0) hclen--;
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLengths[ORDER[k]], 3);
  for (const [s, eb, ev] of cl) {
    bw.writeRev(clCodes[s], clLengths[s]);
    if (eb > 0) bw.write(ev, eb);
  }
  for (const t of tokens) {
    if (t[0] === 0) {
      bw.writeRev(litCodes[t[1]], litLengths[t[1]]);
    } else {
      const s = lenSymbol(t[1]);
      bw.writeRev(litCodes[257 + s], litLengths[257 + s]);
      if (LEN_EXTRA[s] > 0) bw.write(t[1] - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSymbol(t[2]);
      bw.writeRev(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(t[2] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeRev(litCodes[256], litLengths[256]);
}

// Encode whole data as a raw deflate stream (no zlib wrapper).
function optimalDeflate(data, { segSize = 262144, maxChain = 256 } = {}) {
  const bw = new BitWriter();
  const { lit: fLit, dist: fDist } = fixedCosts();
  for (let segStart = 0; segStart < data.length; segStart += segSize) {
    const segEnd = Math.min(data.length, segStart + segSize);
    const isFinal = segEnd >= data.length;
    const { matchLen, matchDist } = findMatches(data, segStart, segEnd, maxChain);
    let tokens = parseSegment(data, segStart, segEnd, matchLen, matchDist, fLit, fLit, fDist);
    const { litFreq, distFreq } = countFreq(tokens);
    const litLengths = lengthsFor(litFreq, 15);
    const distLengths = fixDistLengths(lengthsFor(distFreq, 15));
    const litCost = new Float64Array(288);
    const distCost = new Float64Array(32);
    // Unused symbols have length 0; price them at 12 bits in the cost model
    // instead of 0 -- otherwise the DP thinks those literals/matches are
    // free and floods the parse with them (e.g. literal 0 when pass 1 used
    // none, because every zero was covered by a match).
    for (let i = 0; i < 288; i++) litCost[i] = litLengths[i] || 12;
    for (let i = 0; i < 32; i++) distCost[i] = distLengths[i] || 12;
    tokens = parseSegment(data, segStart, segEnd, matchLen, matchDist, litCost, litCost, distCost);
    const f2 = countFreq(tokens);
    const litLengths2 = lengthsFor(f2.litFreq, 15);
    const distLengths2 = fixDistLengths(lengthsFor(f2.distFreq, 15));
    emitBlock(bw, tokens, litLengths2, distLengths2, isFinal);
  }
  bw.align();
  return bw.result();
}

// ------------------------------------------------- chunked zlib (sync flush)

// Raw deflate of `data` in 256 KiB pieces, a fresh Huffman table per piece
// (Z_SYNC_FLUSH between pieces), as one raw stream.
function chunkedDeflate(data, chunk = 262144) {
  return new Promise((resolve, reject) => {
    const parts = [];
    const d = createDeflateRaw({ level: 9 });
    d.on('data', (c) => parts.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(parts)));
    for (let i = 0; i < data.length; i += chunk) {
      d.write(data.subarray(i, Math.min(i + chunk, data.length)));
      if (i + chunk < data.length) d.flush(2);
    }
    d.end();
  });
}

// ------------------------------------------------------------ final encode

// The smallest zlib stream of the screened winner's filtered data.
async function bestZlib(data) {
  let best = null;
  const consider = (stream) => {
    if (best === null || stream.length < best.length) best = stream;
  };
  consider(deflateSync(data, { level: 9, strategy: 0 }));
  consider(deflateSync(data, { level: 9, strategy: 1 }));
  consider(deflateSync(data, { level: 6, strategy: 0 }));
  consider(zlibWrap(await chunkedDeflate(data), data));
  // The optimal parser is always tried: it loses on small streams, but the
  // winner is the minimum over all candidates, so trying it can only help
  // (and on a hidden image it may win where it lost on the practice set).
  consider(zlibWrap(optimalDeflate(data), data));
  return best;
}

// ------------------------------------------------------------------- entry

// Compress one screenshot. Input: { rgba: Uint8Array (width*height*4),
// width, height }. Returns the PNG file as a Uint8Array.
export async function run(input) {
  const { rgba, width, height } = input;
  const { form, data } = screen(rgba, width, height);
  const idat = await bestZlib(data);
  return pngOfForm(width, height, form, idat);
}
