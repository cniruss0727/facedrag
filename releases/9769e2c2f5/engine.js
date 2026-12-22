import { makeFaceWarp, neutralFace, bounds, featureMask, faceMask, SKIN_POINTS } from './face.js';

// The editing engine: a displacement grid for reshaping, paint layers for retouching, and a
// WebGL renderer that draws the preview and the full-resolution result with the same shader.

const LONG_SIDE = 512;
const EDGE_MARGIN = LONG_SIDE * 0.03;
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const smoothstep = t => t * t * (3 - 2 * t);
const CANVAS_PIXELS = 15_000_000; // Safely below the iPhone limit.
const GRID = 64;

/** Remembers which rectangle of a grid a stroke has touched, so undo stores only that. */
class DirtyRect {
  constructor() { this.clear(); }
  clear() { this.x0 = this.y0 = Infinity; this.x1 = this.y1 = -1; }
  add(x0, y0, x1, y1) {
    this.x0 = Math.min(this.x0, x0); this.y0 = Math.min(this.y0, y0);
    this.x1 = Math.max(this.x1, x1); this.y1 = Math.max(this.y1, y1);
  }
  get empty() { return this.x1 < 0; }
}

/** Calls body(cellIndex, x, y, weight) for every cell under a soft round brush. */
function eachCell(grid, cx, cy, radius, body) {
  const x0 = Math.max(0, Math.floor(cx - radius)), x1 = Math.min(grid.width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius)), y1 = Math.min(grid.height - 1, Math.ceil(cy + radius));
  if (!(radius > 0) || x0 > x1 || y0 > y1) return;
  grid.dirty.add(x0, y0, x1, y1);
  const inverse = 1 / (radius * radius);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const t = ((x - cx) ** 2 + (y - cy) ** 2) * inverse;
      if (t < 1) body(y * grid.width + x, x, y, (1 - t) * (1 - t));
    }
  }
}

/**
 * Each cell says where that spot of the edited picture is sampled from in the original:
 * source = position + (cell[0], cell[1]). cell[2] is the "protect" mask. Units are cells.
 */
export class WarpField {
  constructor(width, height) {
    this.width = width; this.height = height;
    this.cells = new Float32Array(width * height * 4);
    this.scratch = new Float32Array(this.cells.length);
    this.dirty = new DirtyRect();
  }

  /** Drags the picture under the brush. */
  push(x0, y0, x1, y1, radius, strength) {
    const distance = Math.hypot(x1 - x0, y1 - y0);
    if (!(distance > 0)) return;
    // Short steps keep the warp smooth: one long step could fold the image over itself.
    const steps = Math.ceil(distance / Math.min(radius * 0.2, EDGE_MARGIN * 0.5));
    const dx = (x1 - x0) / steps, dy = (y1 - y0) / steps;
    for (let i = 0; i < steps; i++) {
      this.#warp(x0 + dx * i, y0 + dy * i, radius, distance / steps, -dx * strength, -dy * strength, 0);
    }
  }

  /** Positive amounts enlarge what is under the brush, negative ones shrink it. */
  scale(x, y, radius, amount) {
    amount = clamp(amount, -0.2, 0.2);
    this.#warp(x, y, radius, radius * Math.abs(amount), 0, 0, -amount);
  }

  restore(cx, cy, radius, amount) {
    const c = this.cells;
    eachCell(this, cx, cy, radius, (i, x, y, w) => {
      const keep = 1 - Math.min(1, w * amount);
      c[i * 4] *= keep; c[i * 4 + 1] *= keep;
    });
  }

  protect(cx, cy, radius) {
    const c = this.cells;
    eachCell(this, cx, cy, radius, (i, x, y, w) => { c[i * 4 + 2] = Math.max(c[i * 4 + 2], Math.min(1, w * 2.5)); });
  }

  clearProtection() {
    this.dirty.add(0, 0, this.width - 1, this.height - 1);
    for (let i = 2; i < this.cells.length; i += 4) this.cells[i] = 0;
  }

  get hasProtection() {
    for (let i = 2; i < this.cells.length; i += 4) if (this.cells[i] > 0) return true;
    return false;
  }

  /** Which spot is showing at (x, y), before finger edits. */
  source(x, y) {
    const d = this.#sample(this.cells, x, y);
    return [x + d[0], y + d[1]];
  }

  protectionAt(x, y) {
    x = clamp(Math.round(x), 0, this.width - 1);
    y = clamp(Math.round(y), 0, this.height - 1);
    return this.cells[(y * this.width + x) * 4 + 2];
  }

  /** Composes a small movement onto the existing warp: new(p) = old(p + o) + o. */
  #warp(cx, cy, radius, reach, moveX, moveY, scale) {
    const { width, height, cells, scratch } = this;
    const pad = radius + reach + 2, maxX = width - 1, maxY = height - 1;
    const first = clamp(Math.floor(cy - pad), 0, maxY) * width * 4;
    const last = (clamp(Math.ceil(cy + pad), 0, maxY) + 1) * width * 4;
    scratch.set(cells.subarray(first, last), first);
    eachCell(this, cx, cy, radius, (i, x, y, weight) => {
      const w = weight * (1 - scratch[i * 4 + 2]);
      // Movement across the photo's border fades out so no gaps get pulled in.
      const ox = (moveX + (x - cx) * scale) * w * Math.min(1, Math.min(x, maxX - x) / EDGE_MARGIN);
      const oy = (moveY + (y - cy) * scale) * w * Math.min(1, Math.min(y, maxY - y) / EDGE_MARGIN);
      const d = this.#sample(scratch, x + ox, y + oy);
      cells[i * 4] = clamp(x + d[0] + ox, 0, maxX) - x;
      cells[i * 4 + 1] = clamp(y + d[1] + oy, 0, maxY) - y;
    });
  }

  #result = [0, 0];
  #sample(grid, px, py) {
    const w = this.width, x = clamp(px, 0, w - 1), y = clamp(py, 0, this.height - 1);
    const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, this.height - 1);
    const fx = x - x0, fy = y - y0;
    const a = (y0 * w + x0) * 4, b = (y0 * w + x1) * 4, c = (y1 * w + x0) * 4, d = (y1 * w + x1) * 4;
    for (let k = 0; k < 2; k++) {
      this.#result[k] = (grid[a + k] * (1 - fx) + grid[b + k] * fx) * (1 - fy)
        + (grid[c + k] * (1 - fx) + grid[d + k] * fx) * fy;
    }
    return this.#result;
  }
}

/**
 * The warp made by the face sliders. It is applied to the photo first and finger edits on top,
 * so either can change without losing the other. Rebuilt from the slider values every time.
 */
export class FaceField {
  constructor(width, height) {
    this.width = width; this.height = height;
    this.offsets = new Float32Array(width * height * 2);
  }

  /** `faces` is a list of { points, settings }, points in cells. */
  build(faces) {
    const { width, height, offsets } = this, maxX = width - 1, maxY = height - 1, p = [0, 0];
    offsets.fill(0);
    for (const face of faces) {
      if (Object.values(face.settings).every(v => v === 0)) continue;
      const { apply, reach } = makeFaceWarp(face.points, face.settings);
      const x0 = Math.max(0, Math.floor(reach.x0)), x1 = Math.min(maxX, Math.ceil(reach.x1));
      const y0 = Math.max(0, Math.floor(reach.y0)), y1 = Math.min(maxY, Math.ceil(reach.y1));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const i = (y * width + x) * 2, startX = x + offsets[i], startY = y + offsets[i + 1];
        p[0] = startX; p[1] = startY;
        apply(p);
        // As with the brushes, nothing is pulled in across the photo's border.
        const dx = (p[0] - startX) * Math.min(1, Math.min(x, maxX - x) / EDGE_MARGIN);
        const dy = (p[1] - startY) * Math.min(1, Math.min(y, maxY - y) / EDGE_MARGIN);
        offsets[i] = clamp(startX + dx, 0, maxX) - x;
        offsets[i + 1] = clamp(startY + dy, 0, maxY) - y;
      }
    }
  }

  sample(px, py) {
    const w = this.width, o = this.offsets, x = clamp(px, 0, w - 1), y = clamp(py, 0, this.height - 1);
    const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, this.height - 1);
    const fx = x - x0, fy = y - y0;
    return [0, 1].map(k => (o[(y0 * w + x0) * 2 + k] * (1 - fx) + o[(y0 * w + x1) * 2 + k] * fx) * (1 - fy)
      + (o[(y1 * w + x0) * 2 + k] * (1 - fx) + o[(y1 * w + x1) * 2 + k] * fx) * fy);
  }
}

/** Paint that sits on the original photo, underneath the warp, so it follows the face. */
export class RetouchField {
  constructor(width, height) {
    this.width = width; this.height = height;
    this.tone = new Float32Array(width * height * 4); // colour premultiplied by opacity
    this.smooth = new Float32Array(width * height);
    this.skin = new Float32Array(width * height).fill(1); // 0 over eyes, brows and lips once known
    this.dirty = new DirtyRect();
  }

  /** Going over a spot twice in one stroke doesn't double it up. */
  beginStroke() {
    this.toneBefore = this.tone.slice();
    this.coverage = new Float32Array(this.smooth.length);
  }

  paintSmooth(cx, cy, radius, strength) {
    eachCell(this, cx, cy, radius, (i, x, y, w) => {
      this.smooth[i] = Math.max(this.smooth[i], Math.min(1, w * 1.6) * strength);
    });
  }

  paintTone(color, cx, cy, radius, strength) {
    eachCell(this, cx, cy, radius, (i, x, y, w) => {
      const cover = this.coverage[i] = Math.max(this.coverage[i], Math.min(1, w * 1.6) * strength);
      for (let k = 0; k < 4; k++) {
        this.tone[i * 4 + k] = this.toneBefore[i * 4 + k] * (1 - cover) + (k < 3 ? color[k] : 1) * cover;
      }
    });
  }

  erase(cx, cy, radius, amount) {
    eachCell(this, cx, cy, radius, (i, x, y, w) => {
      const keep = 1 - Math.min(1, w * amount);
      this.smooth[i] *= keep;
      for (let k = 0; k < 4; k++) this.tone[i * 4 + k] *= keep;
    });
  }
}

/**
 * Fingers land near a spot, not on it. Finds what stands out from the skin around the tap
 * and returns its centre, or the tap itself when nothing does.
 */
export function centerOnSpot(cx, cy, radius, imageWidth, imageHeight, read) {
  const reach = radius * 1.4;
  const x0 = Math.max(0, Math.floor(cx - reach)), x1 = Math.min(imageWidth, Math.ceil(cx + reach));
  const y0 = Math.max(0, Math.floor(cy - reach)), y1 = Math.min(imageHeight, Math.ceil(cy + reach));
  if (x1 - x0 < 4 || y1 - y0 < 4) return [cx, cy];
  const { data, width } = read(x0, y0, x1 - x0, y1 - y0), step = Math.max(1, Math.floor(radius / 20));
  const inside = [], around = [];
  for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
    const d = Math.hypot(x - cx, y - cy), i = ((y - y0) * width + x - x0) * 4;
    if (d < reach) (d < radius ? inside : around).push([x, y, data[i], data[i + 1], data[i + 2]]);
  }
  const median = list => list.sort((a, b) => a - b)[list.length >> 1];
  if (around.length < 8) return [cx, cy];
  const skin = [2, 3, 4].map(k => median(around.map(p => p[k])));
  const off = p => Math.hypot(p[2] - skin[0], p[3] - skin[1], p[4] - skin[2]);
  const usual = median(around.map(off)) * 2.5 + 6;
  let sx = 0, sy = 0, total = 0;
  for (const p of inside) {
    const w = Math.max(0, off(p) - usual);
    sx += p[0] * w; sy += p[1] * w; total += w;
  }
  if (total < inside.length * 0.5) return [cx, cy];
  const dx = sx / total - cx, dy = sy / total - cy, limit = Math.min(1, radius * 0.6 / (Math.hypot(dx, dy) || 1));
  return [cx + dx * limit, cy + dy * limit];
}

/**
 * Covers a spot with skin texture from right next to it, shifted to match the colour all
 * around the spot's rim. The blend uses mean-value coordinates, which match gradient-domain
 * healing closely without solving an equation. `read(x, y, w, h)` returns ImageData. Returns
 * {x, y, before, after, donor}; pass `donor` back in to repeat the repair at another size.
 */
export function healBlemish(cx, cy, radius, imageWidth, imageHeight, read, from = null) {
  radius = Math.max(radius, 3);
  const size = Math.max(1, Math.floor(radius * 0.08)), reach = radius + size + 1;
  const x0 = Math.max(0, Math.floor(cx - reach)), x1 = Math.min(imageWidth, Math.floor(cx + reach) + 1);
  const y0 = Math.max(0, Math.floor(cy - reach)), y1 = Math.min(imageHeight, Math.floor(cy + reach) + 1);
  const w = x1 - x0, h = y1 - y0;
  if (w <= 2 * size || h <= 2 * size) return null;
  const before = read(x0, y0, w, h);
  cx -= x0; cy -= y0;

  const average = (image, p) => {
    const sum = [0, 0, 0];
    for (let y = p.y - size; y <= p.y + size; y++) for (let x = p.x - size; x <= p.x + size; x++) {
      for (let k = 0; k < 3; k++) sum[k] += image.data[(y * w + x) * 4 + k];
    }
    return sum.map(v => v / (2 * size + 1) ** 2);
  };
  // Colour variance inside the donor disc, so brows, lips or other spots aren't copied in.
  const unevenness = image => {
    const sum = [0, 0, 0], step = Math.max(1, Math.floor(radius / 12));
    let squares = 0, n = 0;
    for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
      if ((x - cx) ** 2 + (y - cy) ** 2 >= radius * radius) continue;
      for (let k = 0; k < 3; k++) { const v = image.data[(y * w + x) * 4 + k]; sum[k] += v; squares += v * v; }
      n++;
    }
    return n ? squares / n - sum.reduce((t, v) => t + (v / n) ** 2, 0) : Infinity;
  };

  const rim = [];
  for (let i = 0; i < 32; i++) {
    const a = i / 32 * 2 * Math.PI;
    const p = { x: Math.round(cx + Math.cos(a) * radius), y: Math.round(cy + Math.sin(a) * radius) };
    if (p.x >= size && p.x < w - size && p.y >= size && p.y < h - size) rim.push(p);
  }
  if (rim.length < 8) return null;
  const targetRim = rim.map(p => average(before, p));

  let best = null;
  const places = from ? [[clamp(x0 + Math.round(from[0]), 0, imageWidth - w) - x0, clamp(y0 + Math.round(from[1]), 0, imageHeight - h) - y0]] : [];
  if (!from) for (const distance of [2.1, 2.8, 3.6]) for (let i = 0; i < 12; i++) {
    const a = (i + distance) / 12 * 2 * Math.PI;
    places.push([Math.trunc(Math.cos(a) * distance * radius), Math.trunc(Math.sin(a) * distance * radius)]);
  }
  for (const place of places) {
    const dx = x0 + place[0], dy = y0 + place[1];
    if (dx < 0 || dy < 0 || dx + w > imageWidth || dy + h > imageHeight) continue;
    const donor = read(dx, dy, w, h);
    const shifts = rim.map((p, j) => average(donor, p).map((v, k) => targetRim[j][k] - v));
    const score = shifts.reduce((t, s) => t + s[0] ** 2 + s[1] ** 2 + s[2] ** 2, 0) / rim.length + unevenness(donor);
    if (!best || score < best.score) best = { score, donor, shifts, place };
  }
  if (!best) return null;

  const whole = rim.length === 32, n = rim.length; // A rim cut off by the photo's border has gaps.
  const length = new Float64Array(n), corner = new Float64Array(n);
  const after = new ImageData(new Uint8ClampedArray(before.data), w, h, { colorSpace: before.colorSpace });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const t = Math.hypot(x - cx, y - cy) / radius;
    if (t >= 1) continue;
    let r = 0, g = 0, b = 0, total = 0;
    for (let j = 0; j < n; j++) length[j] = Math.max(0.5, Math.hypot(rim[j].x - x, rim[j].y - y));
    if (whole) for (let j = 0; j < n; j++) {
      const k = (j + 1) % n, ax = rim[j].x - x, ay = rim[j].y - y, bx = rim[k].x - x, by = rim[k].y - y;
      corner[j] = Math.abs(ax * by - ay * bx) / Math.max(1e-3, length[j] * length[k] + ax * bx + ay * by);
    }
    for (let j = 0; j < n; j++) {
      const s = best.shifts[j];
      const weight = whole ? (corner[j] + corner[(j + n - 1) % n]) / length[j] : 1 / length[j] ** 2;
      r += s[0] * weight; g += s[1] * weight; b += s[2] * weight; total += weight;
    }
    const blend = smoothstep(Math.min(1, (1 - t) / 0.25)), i = (y * w + x) * 4, d = best.donor.data;
    after.data[i] = before.data[i] * (1 - blend) + (d[i] + r / total) * blend;
    after.data[i + 1] = before.data[i + 1] * (1 - blend) + (d[i + 1] + g / total) * blend;
    after.data[i + 2] = before.data[i + 2] * (1 - blend) + (d[i + 2] + b / total) * blend;
  }
  return { x: x0, y: y0, before, after, donor: best.place };
}

// MARK: Rendering

const VERTEX = `#version 300 es
uniform vec4 rect;
out vec2 uv;
void main() {
  uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  gl_Position = vec4(rect.xy + uv * rect.zw, 0, 1);
}`;

const DRAW = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 result;
uniform sampler2D photo, field, smoothed, tone, smoothMask, faceField, fine, skin;
uniform vec2 fieldToUV;
uniform float edits, maskOpacity;
uniform vec4 part; // Which part of the photo the photo texture holds: corner and size.
uniform vec4 skinColor; // Hue of this person's skin, and 1 once a face is known.

vec3 hue(vec3 c) { return c / max(dot(c, vec3(1)), 0.01); }

// Sharper than the GPU's own scaling when a spot is magnified, as in an enlarged eye.
vec3 samplePhoto(vec2 at) {
  at = (at - part.xy) / part.zw;
  vec2 size = vec2(textureSize(photo, 0)), dx = dFdx(at), dy = dFdy(at);
  if (max(length(dx * size), length(dy * size)) > 1.02) return textureGrad(photo, at, dx, dy).rgb;
  vec2 p = at * size, c = floor(p - 0.5) + 0.5, f = p - c;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f), w12 = w1 + w2;
  vec2 a = (c - 1.0) / size, b = (c + w2 / w12) / size, d = (c + 2.0) / size;
  vec3 sum = textureLod(photo, vec2(a.x, a.y), 0.0).rgb * w0.x * w0.y + textureLod(photo, vec2(b.x, a.y), 0.0).rgb * w12.x * w0.y
    + textureLod(photo, vec2(d.x, a.y), 0.0).rgb * w3.x * w0.y + textureLod(photo, vec2(a.x, b.y), 0.0).rgb * w0.x * w12.y
    + textureLod(photo, b, 0.0).rgb * w12.x * w12.y + textureLod(photo, vec2(d.x, b.y), 0.0).rgb * w3.x * w12.y
    + textureLod(photo, vec2(a.x, d.y), 0.0).rgb * w0.x * w3.y + textureLod(photo, vec2(b.x, d.y), 0.0).rgb * w12.x * w3.y
    + textureLod(photo, d, 0.0).rgb * w3.x * w3.y;
  return clamp(sum, 0.0, 1.0);
}

void main() {
  vec4 cell = texture(field, uv);
  vec2 source = uv + cell.xy * fieldToUV * edits;
  source += texture(faceField, source).xy * (1.0 - cell.z) * fieldToUV * edits;
  vec3 color = samplePhoto(source);
  vec3 base = texture(smoothed, source).rgb;
  // Frequency separation: blotches and shine sit between the two blurs, pores above the finer
  // one. Even out the first, only calm the second, and skin still looks like skin.
  vec3 middle = texture(fine, source).rgb, blotches = middle - base, pores = color - middle;
  float isSkin = texture(skin, source).r;
  float hueOff = distance(hue(base), skinColor.rgb) * skinColor.a;
  float smoothing = texture(smoothMask, source).r * edits * isSkin * (1.0 - smoothstep(0.1, 0.2, hueOff));
  smoothing *= 1.0 - smoothstep(0.1, 0.28, length(blotches)); // Real edges stay.
  color -= smoothing * (blotches + pores * 0.45 * (1.0 - smoothstep(0.15, 0.35, length(pores))));
  // Swap the base colour for the painted one, keeping the skin's own texture on top. Only
  // take on skin: leave lips, eyes, hair and background that the brush touches.
  vec4 paint = texture(tone, source) * edits;
  vec3 target = paint.rgb / max(paint.a, 0.001);
  float baseSum = dot(base, vec3(1)), targetSum = dot(target, vec3(1));
  float hueGap = distance(hue(base), hue(target));
  paint *= isSkin * (1.0 - smoothstep(0.08, 0.14, hueGap)) * smoothstep(0.3, 0.5, baseSum / max(targetSum, 0.01));
  color += paint.rgb - base * paint.a;
  // A trace of noise where skin was evened out, so soft gradients don't show bands.
  float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  color = clamp(color + grain * 1.5 / 255.0 * max(smoothing, paint.a), 0.0, 1.0);
  result = vec4(mix(color, vec3(0.95, 0.25, 0.35), cell.z * maskOpacity * edits), 1);
}`;

// One direction of a bilateral blur: averages neighbours, ignoring very different colours.
const FILTER = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 result;
uniform sampler2D image;
uniform vec2 stride;
uniform float softness; // Low values ignore differing colours, high ones blur everything alike.
void main() {
  vec2 dx = dFdx(uv), dy = dFdy(uv);
  vec3 center = texture(image, uv).rgb, sum = vec3(0);
  float total = 0.0;
  for (int i = -12; i <= 12; i++) {
    vec3 c = textureGrad(image, uv + stride * float(i), dx, dy).rgb, d = c - center;
    float w = exp(-float(i * i) / 72.0 - dot(d, d) / softness);
    sum += c * w;
    total += w;
  }
  result = vec4(sum / total, 1);
}`;

class Renderer {
  constructor(canvas, photo, field, faceField, retouch) {
    Object.assign(this, { canvas, photo, field, faceField, retouch, healed: false, heals: [], faceScale: 1, skinColor: [0, 0, 0, 0] });
    const gl = this.gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
    if (!gl) throw new Error('This browser is too old to run the editor. Update iOS and try again.');
    // Kept for the compare button, from before any blemish removal.
    const s = Math.min(1, 2048 / Math.max(photo.width, photo.height));
    this.original = makeCanvas(photo.width * s, photo.height * s, photo.colorSpace);
    this.original.context.drawImage(photo.canvas, 0, 0, this.original.width, this.original.height);
    this.setUp();
  }

  /** Creates all GPU state. Runs again if iOS throws it away in the background. */
  setUp() {
    const { gl, photo, field } = this;
    if ('drawingBufferColorSpace' in gl) gl.drawingBufferColorSpace = photo.colorSpace;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindVertexArray(gl.createVertexArray());
    this.drawProgram = program(gl, VERTEX, DRAW);
    this.filterProgram = program(gl, VERTEX, FILTER);
    gl.useProgram(this.drawProgram.id);
    ['photo', 'field', 'smoothed', 'tone', 'smoothMask', 'faceField', 'fine', 'skin'].forEach((name, unit) => gl.uniform1i(this.drawProgram[name], unit));

    const upload = source => {
      const texture = makeTexture(gl, source.width, source.height, gl.RGBA8, true);
      // Raw bytes, so the browser never converts colours on the way.
      const pixels = source.context.getImageData(0, 0, source.width, source.height, { colorSpace: source.colorSpace });
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, source.width, source.height, gl.RGBA, gl.UNSIGNED_BYTE,
        new Uint8Array(pixels.data.buffer));
      gl.generateMipmap(gl.TEXTURE_2D);
      return texture;
    };
    this.photoTexture = upload(photo);
    this.originalTexture = upload(this.original);
    this.fieldTexture = makeTexture(gl, field.width, field.height, gl.RGBA16F);
    this.toneTexture = makeTexture(gl, field.width, field.height, gl.RGBA16F);
    this.smoothMaskTexture = makeTexture(gl, field.width, field.height, gl.R16F);
    this.faceTexture = makeTexture(gl, field.width, field.height, gl.RG16F);
    this.skinTexture = makeTexture(gl, field.width, field.height, gl.R16F);

    const float = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
    const s = Math.min(1, 1536 / Math.max(photo.width, photo.height));
    this.smoothSize = [Math.max(1, Math.floor(photo.width * s)), Math.max(1, Math.floor(photo.height * s))];
    const targets = [0, 1, 2].map(() => {
      const texture = makeTexture(gl, ...this.smoothSize, float ? gl.RGBA16F : gl.RGBA8);
      const frame = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      return { texture, frame };
    });
    [this.smoothedTarget, this.scratchTarget, this.fineTarget] = targets;
    this.uploadField();
    this.uploadFace();
    this.uploadRetouch();
    this.uploadSkin();
    this.refreshSmoothed();
  }

  uploadField(y0 = 0, y1 = this.field.height - 1) {
    this.#uploadRows(this.fieldTexture, this.gl.RGBA, this.field.cells, 4, y0, y1);
  }

  uploadFace() {
    this.#uploadRows(this.faceTexture, this.gl.RG, this.faceField.offsets, 2, 0, this.field.height - 1);
  }

  uploadSkin() {
    this.#uploadRows(this.skinTexture, this.gl.RED, this.retouch.skin, 1, 0, this.field.height - 1);
  }

  uploadRetouch(y0 = 0, y1 = this.field.height - 1) {
    this.#uploadRows(this.toneTexture, this.gl.RGBA, this.retouch.tone, 4, y0, y1);
    this.#uploadRows(this.smoothMaskTexture, this.gl.RED, this.retouch.smooth, 1, y0, y1);
  }

  #uploadRows(texture, format, values, channels, y0, y1) {
    const { gl, field: { width } } = this, row = width * channels;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y0, width, y1 - y0 + 1, format, gl.FLOAT, values.subarray(y0 * row, (y1 + 1) * row));
  }

  readPixels(x, y, w, h) {
    return this.photo.context.getImageData(x, y, w, h, { colorSpace: this.photo.colorSpace });
  }

  writePixels(image, x, y) {
    const { gl } = this;
    this.photo.context.putImageData(image, x, y);
    gl.bindTexture(gl.TEXTURE_2D, this.photoTexture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, image.width, image.height, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array(image.data.buffer));
    gl.generateMipmap(gl.TEXTURE_2D);
    this.healed = true;
    this.refreshSmoothed();
  }

  refreshSmoothed() {
    const { gl, filterProgram: p, smoothedTarget: a, scratchTarget: b, fineTarget: f } = this, [w, h] = this.smoothSize;
    gl.useProgram(p.id);
    gl.uniform4f(p.rect, -1, -1, 2, 2);
    gl.uniform1i(p.image, 0);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0);
    // Radii follow the size of the face: the same blotch is bigger in a close-up.
    const wide = 1.6 * this.faceScale, narrow = 0.28 * this.faceScale, edges = 0.02, all = 1e6;
    for (const [from, to, x, y, softness] of [
      [this.photoTexture, b, narrow / w, 0, all], [b.texture, f, 0, narrow / h, all],
      [f.texture, b, wide / w, 0, edges], [b.texture, a, 0, wide / h, edges],
      [a.texture, b, wide / w, 0, edges], [b.texture, a, 0, wide / h, edges]]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.frame);
      gl.bindTexture(gl.TEXTURE_2D, from);
      gl.uniform2f(p.stride, x, y);
      gl.uniform1f(p.softness, softness);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  /**
   * `rect` places the photo on the canvas in canvas pixels, origin top left. `loupe` adds a
   * magnified square: { x, y, size } on the canvas, and `rect`, the photo relative to it.
   */
  draw(rect, showOriginal, loupe) {
    const { gl, canvas } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.07, 0.07, 0.08, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const place = (r, w, h) => [r.x / w * 2 - 1, 1 - r.y / h * 2, r.width / w * 2, -r.height / h * 2];
    this.#quad(place(rect, canvas.width, canvas.height), showOriginal, 0.45);
    if (!loupe) return;
    const box = [loupe.x, canvas.height - loupe.y - loupe.size, loupe.size, loupe.size].map(Math.round);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(...box);
    gl.viewport(...box);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.#quad(place(loupe.rect, loupe.size, loupe.size), showOriginal, 0.45);
    gl.disable(gl.SCISSOR_TEST);
  }

  /** Renders the edited photo at full size and returns its canvas. */
  export() {
    const { gl, photo } = this, { width, height } = photo;
    const texture = makeTexture(gl, width, height, gl.RGBA8), frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.viewport(0, 0, width, height);
    this.#quad([-1, -1, 2, 2], false, 0); // Bottom-up, so readPixels returns the top row first.
    const pixels = new Uint8ClampedArray(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels.buffer));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(frame);
    gl.deleteTexture(texture);
    const out = makeCanvas(width, height, photo.colorSpace);
    out.context.putImageData(new ImageData(pixels, width, height, { colorSpace: photo.colorSpace }), 0, 0);
    return out.canvas;
  }

  /**
   * Draws the edits onto the photo as it was opened, before it was made smaller for editing.
   * Hands over finished rows from the top: `add(pixels, rows)`.
   */
  async exportOriginal(add, progress = () => {}, STRIP = 512) {
    const { gl, photo } = this, source = new FullPhoto(photo, this.heals), { width, height } = source;
    if (Math.max(width, 512) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) throw new Error('The photo is too wide');
    const target = makeTexture(gl, width, STRIP, gl.RGBA8), frame = gl.createFramebuffer();
    try {
      for (let top = 0; top < height;) {
        let rows = Math.min(STRIP, height - top), [from, to] = this.#sourceRows(top / height, (top + rows) / height);
        while (rows > 64 && (to - from) * height * width > CANVAS_PIXELS) {
          rows = Math.ceil(rows / 16) * 8;
          [from, to] = this.#sourceRows(top / height, (top + rows) / height);
        }
        // Every strip starts and ends on the same grid, so the GPU's scaled-down copies line up
        // and strips meet without a seam.
        const y0 = Math.max(0, Math.floor((from * height - 4) / GRID) * GRID), y1 = Math.ceil((to * height + 4) / GRID) * GRID;
        const image = source.read(0, y0, width, Math.min(y1, height) - y0), missing = Math.round((y1 - y0) * image.width / width) - image.height;
        const texture = makeTexture(gl, image.width, image.height + missing, gl.RGBA8, true);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, image.width, image.height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(image.data.buffer));
        if (missing > 0) { // Below the photo, repeat its last row.
          const last = new Uint8Array(image.data.buffer).subarray(-image.width * 4), fill = new Uint8Array(last.length * missing);
          for (let i = 0; i < missing; i++) fill.set(last, i * last.length);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, image.height, image.width, missing, gl.RGBA, gl.UNSIGNED_BYTE, fill);
        }
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
        gl.viewport(0, 0, width, rows);
        // The whole photo is `height` rows tall; slide it so that row `top` lands first.
        this.#quad([-1, -1 - 2 * top / rows, 2, 2 * height / rows], false, 0, { texture, part: [0, y0 / height, 1, (y1 - y0) / height] });
        const pixels = new Uint8Array(width * rows * 4);
        gl.readPixels(0, 0, width, rows, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteTexture(texture);
        if (gl.isContextLost()) throw new Error('Out of graphics memory');
        add(pixels, rows);
        top += rows;
        progress(top / height);
        await new Promise(done => setTimeout(done)); // Keeps the page alive between strips.
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(frame);
      gl.deleteTexture(target);
      source.release();
    }
  }

  /** Where the pixels between two heights of the result come from, as fractions of the photo. */
  #sourceRows(v0, v1) {
    const { field: { width, height, cells }, faceField } = this;
    const a = clamp(Math.floor(v0 * height - 0.5), 0, height - 1), b = clamp(Math.ceil(v1 * height - 0.5), 0, height - 1);
    let from = a, to = b;
    for (let y = a; y <= b; y++) for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4, sy = y + cells[i + 1];
      const at = sy + faceField.sample(x + cells[i], sy)[1] * (1 - cells[i + 2]);
      if (at < from) from = at;
      if (at > to) to = at;
    }
    return [clamp((from - 3) / height, 0, 1), clamp((to + 4) / height, 0, 1)]; // A few cells spare.
  }

  #quad(rect, showOriginal, maskOpacity, from = null) {
    const { gl, drawProgram: p } = this;
    gl.useProgram(p.id);
    [from?.texture ?? (showOriginal && this.healed ? this.originalTexture : this.photoTexture), this.fieldTexture,
      this.smoothedTarget.texture, this.toneTexture, this.smoothMaskTexture, this.faceTexture, this.fineTarget.texture, this.skinTexture].forEach((texture, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
    });
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform4fv(p.rect, rect);
    gl.uniform2f(p.fieldToUV, 1 / this.field.width, 1 / this.field.height);
    gl.uniform1f(p.edits, showOriginal ? 0 : 1);
    gl.uniform1f(p.maskOpacity, maskOpacity);
    gl.uniform4fv(p.part, from?.part ?? [0, 0, 1, 1]);
    gl.uniform4fv(p.skinColor, this.skinColor);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Frees GPU and canvas memory at once; iPhones run out if two photos linger. */
  dispose() {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    for (const c of [this.photo.canvas, this.original.canvas]) c.width = c.height = 0;
    this.photo.full?.close();
  }
}

/** The photo at its original size, with the same blemishes removed as in the smaller copy. */
class FullPhoto {
  constructor(photo, heals) {
    this.photo = photo;
    this.full = photo.full ?? null; // Missing when the photo is small enough to edit as it is.
    this.width = this.full?.width ?? photo.width;
    this.height = this.full?.height ?? photo.height;
    this.patches = [];
    if (!this.full) return;
    this.canvas = makeCanvas(1, 1, photo.colorSpace);
    for (const { x, y, radius, donor } of heals) {
      const k = this.width / photo.width;
      const patch = healBlemish(x * k, y * k, radius * k, this.width, this.height, (...rect) => this.read(...rect), donor.map(v => v * k));
      if (patch) this.patches.push({ x: patch.x, y: patch.y, image: patch.after });
    }
  }

  /** Too big for one canvas only after extreme stretching; then that part is read a little smaller. */
  read(x, y, w, h) {
    if (!this.full) return this.photo.context.getImageData(x, y, w, h, { colorSpace: this.photo.colorSpace });
    const { canvas: { canvas, context }, photo: { colorSpace } } = this;
    const s = Math.min(1, Math.sqrt(CANVAS_PIXELS / (w * h))), W = Math.floor(w * s), H = Math.floor(h * s);
    if (canvas.width < W || canvas.height < H) { canvas.width = Math.max(canvas.width, W); canvas.height = Math.max(canvas.height, H); }
    context.fillStyle = '#fff';
    context.fillRect(0, 0, W, H);
    context.imageSmoothingEnabled = s < 1;
    context.drawImage(this.full.image, x, y, w, h, 0, 0, W, H);
    for (const patch of this.patches) {
      if (patch.x >= x + w || patch.y >= y + h || patch.x + patch.image.width <= x || patch.y + patch.image.height <= y) continue;
      if (s === 1) { context.putImageData(patch.image, patch.x - x, patch.y - y); continue; }
      const small = makeCanvas(patch.image.width, patch.image.height, colorSpace);
      small.context.putImageData(patch.image, 0, 0);
      context.drawImage(small.canvas, (patch.x - x) * s, (patch.y - y) * s, patch.image.width * s, patch.image.height * s);
    }
    return context.getImageData(0, 0, W, H, { colorSpace });
  }

  release() { if (this.canvas) this.canvas.canvas.width = this.canvas.canvas.height = 0; }
}

function program(gl, vertex, fragment) {
  const id = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(id, shader);
  }
  gl.linkProgram(id);
  if (!gl.getProgramParameter(id, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error('Shader failed: ' + gl.getProgramInfoLog(id) + gl.getAttachedShaders(id).map(s => gl.getShaderInfoLog(s)));
  }
  const result = { id };
  const count = gl.getProgramParameter(id, gl.ACTIVE_UNIFORMS) || 0;
  for (let i = 0; i < count; i++) {
    const { name } = gl.getActiveUniform(id, i);
    result[name] = gl.getUniformLocation(id, name);
  }
  return result;
}

function makeTexture(gl, width, height, format, mipmaps = false) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, mipmaps ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1, format, width, height);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmaps ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return texture;
}

export function makeCanvas(width, height, colorSpace) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext('2d', { colorSpace, willReadFrequently: true });
  return { canvas, context, colorSpace, width: canvas.width, height: canvas.height };
}

/** The richest colour space that both 2D canvas and WebGL support here. */
export function bestColorSpace() {
  const p3 = matchMedia('(color-gamut: p3)').matches && 'drawingBufferColorSpace' in WebGL2RenderingContext.prototype;
  return p3 ? 'display-p3' : 'srgb';
}

// MARK: Editor state

export const TOOLS = {
  face: {}, reshape: { warp: true }, shrink: { warp: true }, enlarge: { warp: true },
  smooth: { retouch: true }, blemish: {}, tone: { retouch: true },
  restore: { warp: true, retouch: true }, protect: { warp: true },
};
const UNDO_LIMIT = 40;

/** One open photo with its edits and undo history. Positions are in grid cells. */
export class Editor {
  constructor(canvas, photo) {
    const s = LONG_SIDE / Math.max(photo.width, photo.height);
    const w = Math.max(8, Math.round(photo.width * s)), h = Math.max(8, Math.round(photo.height * s));
    this.photo = photo;
    this.field = new WarpField(w, h);
    this.retouch = new RetouchField(w, h);
    this.faceField = new FaceField(w, h);
    this.renderer = new Renderer(canvas, photo, this.field, this.faceField, this.retouch);
    this.faces = null; // Unknown until setFaces
    this.faceBefore = null;
    this.pixelsPerCell = photo.width / w;
    this.tool = 'reshape';
    this.strength = 0.6;
    this.toneColor = null;
    this.undoStack = [];
    this.redoStack = [];
    this.stroke = null;
    this.unsaved = false;
  }

  // MARK: Face sliders

  /** `faces` holds landmark points in photo pixels, from findFaces. */
  setFaces(faces) {
    this.faces = faces.map(points => ({
      points: points.map(p => p.map(v => v / this.pixelsPerCell - 0.5)), settings: neutralFace(),
    }));
    if (!faces.length) return;
    const { field: { width, height }, renderer: r, photo } = this;
    this.retouch.skin = featureMask(this.faces.map(face => face.points), width, height);
    r.faceScale = clamp(bounds(faces[0]).size / Math.max(photo.width, photo.height) / 0.3, 0.45, 2);
    const samples = SKIN_POINTS.map(i => {
      const [x, y] = faces[0][i], at = (v, max) => clamp(Math.round(v) - 4, 0, Math.max(0, max - 9));
      const { data } = r.readPixels(at(x, photo.width), at(y, photo.height), 9, 9), sum = [0, 0, 0];
      for (let k = 0; k < data.length; k++) if (k % 4 < 3) sum[k % 4] += data[k];
      const total = sum[0] + sum[1] + sum[2] || 1;
      return sum.map(v => v / total);
    });
    // The middle value, so one shadow or strand of hair doesn't matter.
    r.skinColor = [...[0, 1, 2].map(k => samples.map(s => s[k]).sort((a, b) => a - b)[samples.length >> 1]), 1];
    r.uploadSkin();
    r.refreshSmoothed();
  }

  /** Smooths all the skin of every face at once. */
  smoothFaces() {
    if (!this.faces?.length) return;
    const { retouch, field: { width, height } } = this, mask = faceMask(this.faces.map(face => face.points), width, height);
    this.beginStroke('smooth');
    retouch.dirty.add(0, 0, width - 1, height - 1);
    for (let i = 0; i < mask.length; i++) retouch.smooth[i] = Math.max(retouch.smooth[i], mask[i] * this.strength);
    this.stroke.changed = true;
    this.endStroke();
    this.upload();
  }

  /** Changes a slider. Call endFaceChange when the finger lifts to make it one undo step. */
  setFeature(index, feature, value) {
    this.faceBefore ??= this.#faceSettings();
    this.faces[index].settings[feature] = value;
  }

  endFaceChange() {
    const before = this.faceBefore;
    this.faceBefore = null;
    if (before && JSON.stringify(before) !== JSON.stringify(this.#faceSettings())) this.#remember({ pixels: null, face: before });
  }

  #faceSettings() { return this.faces.map(face => ({ ...face.settings })); }

  uploadFace() {
    this.faceField.build(this.faces ?? []);
    this.renderer.uploadFace();
  }

  /** Which spot of the original photo is showing at (x, y). */
  source(x, y) {
    const [mx, my] = this.field.source(x, y), [dx, dy] = this.faceField.sample(mx, my);
    const free = 1 - this.field.protectionAt(x, y);
    return [mx + dx * free, my + dy * free];
  }

  // MARK: Strokes

  beginStroke(tool = this.tool) {
    const parts = TOOLS[tool];
    this.stroke = { tool, changed: false, pixels: null,
      cells: parts.warp && this.field.cells.slice(),
      tone: parts.retouch && this.retouch.tone.slice(), smooth: parts.retouch && this.retouch.smooth.slice() };
    this.field.dirty.clear();
    this.retouch.dirty.clear();
    if (parts.retouch) this.retouch.beginStroke();
  }

  drag(x0, y0, x1, y1, radius) {
    if (!this.stroke) return;
    const { tool } = this.stroke, { field, retouch, strength } = this;
    if (tool === 'reshape') {
      if (x0 === x1 && y0 === y1) return;
      field.push(x0, y0, x1, y1, radius, strength);
    } else if (tool === 'protect' || tool === 'smooth' || (tool === 'tone' && this.toneColor)) {
      const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (radius * 0.15)));
      for (let i = 1; i <= steps; i++) {
        const x = x0 + (x1 - x0) * i / steps, y = y0 + (y1 - y0) * i / steps;
        if (tool === 'protect') { field.protect(x, y, radius); continue; }
        const [sx, sy] = this.source(x, y);
        if (tool === 'smooth') retouch.paintSmooth(sx, sy, radius, strength);
        else retouch.paintTone(this.toneColor, sx, sy, radius, strength);
      }
    } else return;
    this.stroke.changed = true;
  }

  /** For tools that build up while a finger rests. Returns whether anything changed. */
  hold(x, y, radius, seconds) {
    if (!this.stroke) return false;
    const amount = this.strength * seconds;
    switch (this.stroke.tool) {
      case 'shrink': this.field.scale(x, y, radius, -amount * 0.8); break;
      case 'enlarge': this.field.scale(x, y, radius, amount * 0.8); break;
      case 'restore': {
        const [sx, sy] = this.source(x, y);
        this.retouch.erase(sx, sy, radius, amount * 8);
        this.field.restore(x, y, radius, amount * 8);
        break;
      }
      default: return false;
    }
    return this.stroke.changed = true;
  }

  heal(x, y, radius) {
    if (!this.stroke) return false;
    const [sx, sy] = this.source(x, y), k = this.pixelsPerCell, r = this.renderer;
    const image = [this.photo.width, this.photo.height, (...rect) => r.readPixels(...rect)];
    const center = centerOnSpot((sx + 0.5) * k, (sy + 0.5) * k, radius * k, ...image);
    const result = healBlemish(...center, radius * k, ...image);
    if (!result) return false;
    r.writePixels(result.after, result.x, result.y);
    this.stroke.pixels = { x: result.x, y: result.y, image: result.before, heals: r.heals };
    r.heals = [...r.heals, { x: center[0], y: center[1], radius: radius * k, donor: result.donor }];
    return this.stroke.changed = true;
  }

  /** Averages the skin colour around a spot, including any tone already painted there. */
  pickTone(x, y, radius) {
    const [sx, sy] = this.source(x, y), k = this.pixelsPerCell, reach = clamp(radius * k, 2, 60);
    const cx = (sx + 0.5) * k, cy = (sy + 0.5) * k;
    const x0 = Math.max(0, Math.floor(cx - reach)), x1 = Math.min(this.photo.width, Math.ceil(cx + reach));
    const y0 = Math.max(0, Math.floor(cy - reach)), y1 = Math.min(this.photo.height, Math.ceil(cy + reach));
    if (x0 >= x1 || y0 >= y1) return;
    const { data } = this.renderer.readPixels(x0, y0, x1 - x0, y1 - y0), sum = [0, 0, 0];
    for (let i = 0; i < data.length; i++) if (i % 4 < 3) sum[i % 4] += data[i];
    const { tone, width, height } = this.retouch;
    const cell = (clamp(Math.round(sy), 0, height - 1) * width + clamp(Math.round(sx), 0, width - 1)) * 4;
    this.toneColor = sum.map((v, i) => v / (data.length / 4) / 255 * (1 - tone[cell + 3]) + tone[cell + i]);
  }

  endStroke() {
    const s = this.stroke;
    this.stroke = null;
    if (!s?.changed) return;
    const edit = { pixels: s.pixels };
    if (s.cells && !this.field.dirty.empty) edit.warp = [cut(this.field, s.cells, 4)];
    if (s.tone && !this.retouch.dirty.empty) edit.retouch = [cut(this.retouch, s.tone, 4), cut(this.retouch, s.smooth, 1)];
    this.#remember(edit);
  }

  #remember(edit) {
    this.undoStack.push(edit);
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.redoStack = [];
    this.unsaved = true;
  }

  /** Drops the stroke, for when a second finger lands to zoom. */
  cancelStroke() {
    const s = this.stroke;
    this.stroke = null;
    if (!s) return;
    if (s.cells) this.field.cells.set(s.cells);
    if (s.tone) { this.retouch.tone.set(s.tone); this.retouch.smooth.set(s.smooth); }
    this.upload();
  }

  clearProtection() {
    this.beginStroke('protect');
    this.field.clearProtection();
    this.stroke.changed = true;
    this.endStroke();
    this.upload();
  }

  undo() { this.#step(this.undoStack, this.redoStack); }
  redo() { this.#step(this.redoStack, this.undoStack); }

  #step(from, to) {
    if (this.stroke || this.faceBefore || !from.length) return;
    const edit = from.pop(), inverse = { pixels: null };
    if (edit.warp) inverse.warp = [swap(this.field, this.field.cells, edit.warp[0])];
    if (edit.retouch) inverse.retouch = [swap(this.retouch, this.retouch.tone, edit.retouch[0]),
      swap(this.retouch, this.retouch.smooth, edit.retouch[1])];
    if (edit.pixels) {
      const { x, y, image, heals } = edit.pixels;
      inverse.pixels = { x, y, image: this.renderer.readPixels(x, y, image.width, image.height), heals: this.renderer.heals };
      this.renderer.heals = heals;
      this.renderer.writePixels(image, x, y);
    }
    if (edit.face) {
      inverse.face = this.#faceSettings();
      this.faces.forEach((face, i) => { face.settings = { ...edit.face[i] }; });
      this.uploadFace();
    }
    to.push(inverse);
    this.unsaved = true;
    this.upload();
  }

  /** Sends only the rows the current stroke has touched, to keep dragging smooth. */
  uploadStroke() {
    const { field, retouch, renderer } = this;
    if (!field.dirty.empty) renderer.uploadField(field.dirty.y0, field.dirty.y1);
    if (!retouch.dirty.empty) renderer.uploadRetouch(retouch.dirty.y0, retouch.dirty.y1);
  }

  upload() {
    this.renderer.uploadField();
    this.renderer.uploadRetouch();
  }
}

/** Copies the touched rectangle out of `values`, a grid with `channels` numbers per cell. */
function cut(grid, values, channels, rect = grid.dirty) {
  const { x0, y0, x1, y1 } = rect, row = (x1 - x0 + 1) * channels;
  const data = new Float32Array(row * (y1 - y0 + 1));
  for (let y = y0; y <= y1; y++) {
    const start = (y * grid.width + x0) * channels;
    data.set(values.subarray(start, start + row), (y - y0) * row);
  }
  return { x0, y0, x1, y1, channels, data };
}

/** Puts a cut-out back and returns what it replaced. */
function swap(grid, values, piece) {
  const { x0, y0, y1, channels, data } = piece, replaced = cut(grid, values, channels, piece);
  const row = data.length / (y1 - y0 + 1);
  for (let y = y0; y <= y1; y++) {
    values.set(data.subarray((y - y0) * row, (y - y0 + 1) * row), (y * grid.width + x0) * channels);
  }
  return replaced;
}
