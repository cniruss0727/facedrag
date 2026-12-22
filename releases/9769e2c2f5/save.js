// Saves at the size of the original photo. Canvases on iPhones are limited to about 16.7 million
// pixels, less than one photo, so the picture is drawn in strips and written to a JPEG here.

const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];
const BRIGHTNESS = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const COLOUR = [17, 18, 24, 47, 18, 21, 26, 66, 24, 26, 56, 99, 47, 66, 99, 99];
const bytes = hex => hex.match(/../g).map(v => parseInt(v, 16));

/** The standard's tables list common symbols first; the rest follow in order. */
function acSymbols(common) {
  const list = bytes(common), seen = new Set(list);
  for (let run = 0; run < 16; run++) for (let size = 1; size <= 10; size++) if (!seen.has(run << 4 | size)) list.push(run << 4 | size);
  return list;
}
const DC = [[[0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], [...Array(12).keys()]], [[0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], [...Array(12).keys()]]];
const AC = [
  [[0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125], acSymbols('01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282')],
  [[0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119], acSymbols('0001020311040521310612415107617113223281081442 91a1b1c109233352f0156272d10a162434e125f1'.replace(' ', ''))],
];

function codes([counts, symbols]) {
  const table = { code: new Uint16Array(256), size: new Uint8Array(256) };
  let code = 0, k = 0;
  counts.forEach((count, i) => {
    for (let j = 0; j < count; j++) { table.code[symbols[k]] = code++; table.size[symbols[k++]] = i + 1; }
    code <<= 1;
  });
  return table;
}

/** Writes a JPEG a few rows at a time, with full colour detail (4:4:4). */
export class JpegWriter {
  constructor(width, height, quality, profile = []) {
    Object.assign(this, { width, height, parts: [], buffer: new Uint8Array(1 << 20), at: 0, bits: 0, held: 0, last: [0, 0, 0] });
    const scale = quality < 50 ? 5000 / quality : 200 - quality * 2;
    const table = base => Array.from({ length: 64 }, (_, i) => Math.min(255, Math.max(1, Math.floor((base(i) * scale + 50) / 100))));
    const tables = [table(i => BRIGHTNESS[i]), table(i => (i & 7) < 4 && i < 32 ? COLOUR[(i >> 3) * 4 + (i & 7)] : 99)];
    // The transform below leaves each value scaled by these factors; divide them out here.
    const aan = [0, 1, 2, 3, 4, 5, 6, 7].map(i => i ? Math.cos(i * Math.PI / 16) * Math.SQRT2 : 1);
    this.divide = tables.map(t => Float32Array.from(t, (q, i) => 1 / (q * aan[i >> 3] * aan[i & 7] * 8)));
    this.dc = DC.map(codes);
    this.ac = AC.map(codes);
    this.block = new Float32Array(64);
    this.values = new Int32Array(64);
    const segment = (marker, data) => [0xff, marker, data.length + 2 >> 8, data.length + 2 & 255, ...data];
    this.parts.push(new Uint8Array([0xff, 0xd8,
      ...segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]), ...profile,
      ...tables.flatMap((t, i) => segment(0xdb, [i, ...ZIGZAG.map(z => t[z])])),
      ...segment(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]),
      ...[0, 1].flatMap(i => [...segment(0xc4, [i, ...DC[i][0], ...DC[i][1]]), ...segment(0xc4, [0x10 | i, ...AC[i][0], ...AC[i][1]])]),
      ...segment(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0])]));
  }

  /** `pixels` is RGBA. Every call but the last needs a multiple of 8 rows. */
  add(pixels, rows) {
    const { width, block } = this;
    for (let top = 0; top < rows; top += 8) for (let left = 0; left < width; left += 8) {
      for (let part = 0; part < 3; part++) {
        for (let y = 0, k = 0; y < 8; y++) {
          const row = Math.min(top + y, rows - 1) * width; // Past the border, repeat the last pixel.
          for (let x = 0; x < 8; x++, k++) {
            const i = (row + (left + x < width ? left + x : width - 1)) * 4, r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
            block[k] = part === 0 ? 0.299 * r + 0.587 * g + 0.114 * b - 128
              : part === 1 ? -0.168735892 * r - 0.331264108 * g + 0.5 * b : 0.5 * r - 0.418687589 * g - 0.081312411 * b;
          }
        }
        this.#encode(part);
      }
    }
  }

  finish() {
    if (this.held) this.#put((1 << 8 - this.held) - 1, 8 - this.held);
    this.parts.push(this.buffer.slice(0, this.at), new Uint8Array([0xff, 0xd9]));
    return new Blob(this.parts, { type: 'image/jpeg' });
  }

  #put(value, size) {
    this.bits = this.bits << size | value;
    this.held += size;
    while (this.held >= 8) {
      const byte = this.bits >> this.held - 8 & 255;
      this.buffer[this.at++] = byte;
      if (byte === 255) this.buffer[this.at++] = 0;
      this.held -= 8;
    }
    this.bits &= (1 << this.held) - 1;
  }

  #encode(part) {
    const { block, values, buffer } = this, kind = part ? 1 : 0, divide = this.divide[kind], dc = this.dc[kind], ac = this.ac[kind];
    if (this.at > buffer.length - 1024) { this.parts.push(buffer.slice(0, this.at)); this.at = 0; }
    transform(block, 1, 8);
    transform(block, 8, 1);
    let end = 0;
    for (let i = 0; i < 64; i++) {
      const z = ZIGZAG[i], v = Math.round(block[z] * divide[z]);
      values[i] = i ? Math.min(1023, Math.max(-1023, v)) : v;
      if (v) end = i;
    }
    const step = values[0] - this.last[part];
    this.last[part] = values[0];
    let size = 32 - Math.clz32(Math.abs(step));
    this.#put(dc.code[size], dc.size[size]);
    if (size) this.#put(step < 0 ? step + (1 << size) - 1 : step, size);
    let run = 0;
    for (let i = 1; i <= end; i++) {
      const v = values[i];
      if (!v) { run++; continue; }
      for (; run > 15; run -= 16) this.#put(ac.code[0xf0], ac.size[0xf0]);
      size = 32 - Math.clz32(Math.abs(v));
      this.#put(ac.code[run << 4 | size], ac.size[run << 4 | size]);
      this.#put(v < 0 ? v + (1 << size) - 1 : v, size);
      run = 0;
    }
    if (end < 63) this.#put(ac.code[0], ac.size[0]);
  }
}

/** Arai, Agui and Nakajima's fast cosine transform, on eight rows or eight columns. */
function transform(d, step, next) {
  for (let n = 0, i = 0; n < 8; n++, i += next) {
    const a = i + step, b = a + step, c = b + step, e = c + step, f = e + step, g = f + step, h = g + step;
    const s0 = d[i] + d[h], s7 = d[i] - d[h], s1 = d[a] + d[g], s6 = d[a] - d[g], s2 = d[b] + d[f], s5 = d[b] - d[f], s3 = d[c] + d[e], s4 = d[c] - d[e];
    const t0 = s0 + s3, t3 = s0 - s3, t1 = s1 + s2, z1 = (s1 - s2 + t3) * 0.707106781;
    d[i] = t0 + t1; d[e] = t0 - t1; d[b] = t3 + z1; d[g] = t3 - z1;
    const u0 = s4 + s5, u1 = s5 + s6, u2 = s6 + s7, z5 = (u0 - u2) * 0.382683433;
    const z2 = 0.541196100 * u0 + z5, z4 = 1.306562965 * u2 + z5, z3 = u1 * 0.707106781, z11 = s7 + z3, z13 = s7 - z3;
    d[f] = z13 + z2; d[c] = z13 - z2; d[a] = z11 + z4; d[h] = z11 - z4;
  }
}

/** The colour profile this browser puts in its own JPEGs, so ours show the same colours. */
export async function colourProfile(canvas) {
  const blob = await new Promise(done => canvas.toBlob(done, 'image/jpeg'));
  const data = new Uint8Array(await blob.arrayBuffer()), found = [];
  for (let i = 2; i + 4 < data.length && data[i] === 0xff && data[i + 1] !== 0xda;) {
    const end = i + 2 + (data[i + 2] << 8 | data[i + 3]);
    if (data[i + 1] === 0xe2 && String.fromCharCode(...data.subarray(i + 4, i + 15)) === 'ICC_PROFILE') found.push(...data.subarray(i, end));
    i = end;
  }
  return found;
}
