// Finds faces, and turns the face sliders into a warp. Everything runs on the device: the
// model and its runtime are served from this site's own vendor folder.

// This file runs from src/ in tests and from releases/<id>/ on the site.
const SITE = import.meta.url.replace(/(src|releases\/[^/]+)\/[^/]*$/, '');
const VENDOR = SITE + 'vendor/mediapipe-0.10.21/';
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const smoothstep = t => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

export const FEATURES = ['eyes', 'jaw', 'width', 'chin', 'nose', 'lips'];
export const neutralFace = () => Object.fromEntries(FEATURES.map(name => [name, 0]));

// MARK: Detection

let landmarker = null;

async function load() {
  const { FaceLandmarker } = await import(VENDOR + 'vision_bundle.mjs');
  return FaceLandmarker.createFromOptions(
    { wasmLoaderPath: VENDOR + 'vision_wasm_internal.js', wasmBinaryPath: VENDOR + 'vision_wasm_internal.wasm' },
    { baseOptions: { modelAssetPath: VENDOR + 'face_landmarker.task', delegate: 'CPU' }, runningMode: 'IMAGE', numFaces: 6 });
}

/** Returns one array of 478 [x, y] points per face, in photo pixels, largest face first. */
export async function findFaces(canvas) {
  landmarker ??= load();
  let detector;
  try {
    detector = await landmarker;
  } catch (error) {
    landmarker = null; // So the next try downloads again.
    throw error;
  }
  const { width, height } = canvas;
  const faces = detectIn(detector, canvas, 0, 0, width, height);
  // The model misses faces that are small in the frame, so look closer, part by part.
  for (const [part, starts] of [[0.6, [0, 0.4]], [0.36, [0, 0.32, 0.64]]]) {
    if (faces.length) break;
    for (const y of starts) for (const x of starts) {
      for (const face of detectIn(detector, canvas, x * width, y * height, part * width, part * height)) {
        const a = bounds(face);
        const known = faces.some(other => {
          const b = bounds(other);
          return Math.hypot(a.x - b.x, a.y - b.y) < Math.max(a.size, b.size) * 0.5;
        });
        if (!known) faces.push(face);
      }
    }
  }
  return faces.sort((a, b) => bounds(b).size - bounds(a).size);
}

function detectIn(detector, canvas, x, y, w, h) {
  const scale = Math.min(1, 1280 / Math.max(w, h));
  const view = document.createElement('canvas');
  view.width = Math.max(1, Math.round(w * scale));
  view.height = Math.max(1, Math.round(h * scale));
  view.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, view.width, view.height);
  const { faceLandmarks } = detector.detect(view);
  view.width = view.height = 0;
  return faceLandmarks.map(points => points.map(p => [x + p.x * w, y + p.y * h]));
}

/** Centre and size of a face outline. */
export function bounds(points) {
  const outline = OUTLINE.map(i => points[i]), xs = outline.map(p => p[0]), ys = outline.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, size: Math.max(x1 - x0, y1 - y0) };
}

// MARK: Landmarks, by their number in the face mesh. "Left" is the left of the picture.

const OUTLINE = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152,
  148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const LEFT_EYE = [33, 133, 159, 145], RIGHT_EYE = [362, 263, 386, 374];
const NOSE = { sides: [129, 358], top: 168, base: 2 };
const LIPS = { corners: [61, 291], top: 0, bottom: 17 };
const CHIN = 152, JAW = [136, 365], CHEEKS = [234, 454];

const mean = points => [0, 1].map(k => points.reduce((sum, p) => sum + p[k], 0) / points.length);
const EYE_RINGS = [[33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
  [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466]];
const BROWS = [[70, 63, 105, 66, 107, 55, 65, 52, 53, 46], [300, 293, 334, 296, 336, 285, 295, 282, 283, 276]];
const LIP_RING = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185];
/** Places that are nearly always bare skin: cheeks, beside the nose, forehead. */
export const SKIN_POINTS = [50, 280, 205, 425, 151];

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// MARK: Masks, on the editing grid

/** Fills shapes, softens their edges, and returns 0...1 per cell. */
function paintShapes(shapes, width, height, blur) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const c = canvas.getContext('2d', { willReadFrequently: true });
  c.fillStyle = '#fff';
  for (const { points, grow } of shapes) {
    const [cx, cy] = mean(points);
    c.beginPath();
    for (const [x, y] of points) c.lineTo(cx + (x - cx) * grow + 0.5, cy + (y - cy) * grow + 0.5);
    c.fill();
  }
  const { data } = c.getImageData(0, 0, width, height);
  let mask = new Float32Array(width * height), other = new Float32Array(width * height);
  for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] / 255;
  // Two box blurs each way come close to a round one.
  const r = Math.max(1, Math.round(blur));
  for (let pass = 0; pass < 2; pass++) {
    for (const [count, length, step, stride] of [[height, width, 1, width], [width, height, width, 1]]) {
      for (let line = 0; line < count; line++) {
        const at = k => line * stride + clamp(k, 0, length - 1) * step;
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += mask[at(k)];
        for (let k = 0; k < length; k++) {
          other[at(k)] = sum / (2 * r + 1);
          sum += mask[at(k + r + 1)] - mask[at(k - r)];
        }
      }
      [mask, other] = [other, mask];
    }
  }
  return mask;
}

/** 1 on skin, 0 over eyes, brows and lips. */
export function featureMask(faces, width, height) {
  const shapes = faces.flatMap(p => [
    ...EYE_RINGS.map(ring => ({ points: ring.map(i => p[i]), grow: 1.25 })),
    ...BROWS.map(ring => ({ points: ring.map(i => p[i]), grow: 1.12 })),
    { points: LIP_RING.map(i => p[i]), grow: 1.04 },
  ]);
  return paintShapes(shapes, width, height, bounds(faces[0]).size * 0.008).map(v => 1 - Math.min(1, v * 1.15));
}

/** 1 inside every face, fading out before the edge. */
export function faceMask(faces, width, height) {
  return paintShapes(faces.map(p => ({ points: OUTLINE.map(i => p[i]), grow: 0.96 })), width, height, bounds(faces[0]).size * 0.03);
}

// MARK: Sliders to warp

const TURN = 2 * Math.PI, STEPS = 360;

/**
 * Prepares one face for warping. `points` are in grid cells. Settings run from -1 to 1.
 * Returns apply(p), which moves an output position [x, y] to where it samples from, in place,
 * and `reach`, the box outside which nothing moves.
 */
export function makeFaceWarp(points, values) {
  // Finer control near the middle, where natural-looking changes are.
  const settings = Object.fromEntries(Object.entries(values).map(([name, v]) => [name, Math.sign(v) * Math.abs(v) ** 1.3]));
  // Axes that follow the tilt of the head.
  const eyeLine = [points[263][0] - points[33][0], points[263][1] - points[33][1]], length = Math.hypot(...eyeLine) || 1;
  const ux = eyeLine[0] / length, uy = eyeLine[1] / length;

  // Eyes, nose and lips: stretch a soft oval around each one.
  const ovals = [];
  const add = (center, rx, ry, across, down) => {
    if (across || down) ovals.push({ x: center[0], y: center[1], rx, ry, across, down });
  };
  for (const eye of [LEFT_EYE, RIGHT_EYE]) {
    const radius = distance(points[eye[0]], points[eye[1]]) * 1.05;
    add(mean(eye.map(i => points[i])), radius, radius, settings.eyes * 0.3, settings.eyes * 0.3);
  }
  {
    const [a, b] = NOSE.sides.map(i => points[i]), top = points[NOSE.top], base = points[NOSE.base];
    const long = distance(top, base), middle = mean([a, b]);
    const center = [0, 1].map(k => middle[k] + (top[k] - base[k]) * 0.22);
    add(center, distance(a, b) * 1.1, long * 0.75, settings.nose * 0.32, 0);
  }
  {
    const [a, b] = LIPS.corners.map(i => points[i]), wide = distance(a, b);
    const tall = distance(points[LIPS.top], points[LIPS.bottom]);
    add(mean([a, b, points[LIPS.top], points[LIPS.bottom]]), wide * 0.85, Math.max(tall * 0.95, wide * 0.42),
      settings.lips * 0.12, settings.lips * 0.36);
  }

  // Jaw, width and chin: move the outline toward or away from the middle of the face, fading
  // out into the cheeks and the background. Stored by angle around the middle.
  const outline = OUTLINE.map(i => points[i]), [cx, cy] = mean(outline);
  const angleOf = p => Math.atan2(p[1] - cy, p[0] - cx);
  const radii = new Float32Array(STEPS), shift = new Float32Array(STEPS);
  const ring = outline.map(p => ({ angle: (angleOf(p) + TURN) % TURN, radius: distance(p, [cx, cy]) }))
    .sort((a, b) => a.angle - b.angle);
  for (let i = 0, next = 0; i < STEPS; i++) {
    const angle = i / STEPS * TURN;
    while (next < ring.length && ring[next].angle < angle) next++;
    const b = ring[next % ring.length], a = ring[(next + ring.length - 1) % ring.length];
    const gap = (b.angle - a.angle + TURN) % TURN || 1, t = ((angle - a.angle + TURN) % TURN) / gap;
    radii[i] = a.radius + (b.radius - a.radius) * t;
  }
  smoothRing(radii);
  const bump = (point, spread, amount) => {
    if (!amount) return;
    const center = angleOf(points[point]);
    for (let i = 0; i < STEPS; i++) {
      let d = Math.abs(i / STEPS * TURN - center) % TURN;
      if (d > Math.PI) d = TURN - d;
      shift[i] += amount * Math.exp(-((d / spread) ** 2) / 2);
    }
  };
  for (const point of JAW) bump(point, 0.42, settings.jaw * 0.17);
  for (const point of CHEEKS) bump(point, 0.55, settings.width * 0.13);
  bump(CHIN, 0.36, settings.chin * 0.15);
  for (let i = 0; i < STEPS; i++) shift[i] = clamp(shift[i], -0.3, 0.3);
  const reshapes = shift.some(v => Math.abs(v) > 1e-4);

  const INNER = 0.5, OUTER = 1.75;
  const biggest = Math.max(...radii) * OUTER;
  const reach = { x0: cx - biggest, x1: cx + biggest, y0: cy - biggest, y1: cy + biggest };

  const apply = p => {
    if (reshapes) {
      const dx = p[0] - cx, dy = p[1] - cy, r = Math.hypot(dx, dy);
      if (r > 0 && r < biggest) {
        const at = ((Math.atan2(dy, dx) + TURN) % TURN) / TURN * STEPS, i = Math.floor(at) % STEPS, j = (i + 1) % STEPS, f = at - Math.floor(at);
        const radius = radii[i] + (radii[j] - radii[i]) * f, x = r / radius;
        if (x > INNER && x < OUTER) {
          const fade = x < 1 ? smoothstep((x - INNER) / (1 - INNER)) : smoothstep((OUTER - x) / (OUTER - 1));
          const move = -(shift[i] + (shift[j] - shift[i]) * f) * radius * fade / r;
          p[0] += dx * move;
          p[1] += dy * move;
        }
      }
    }
    const x = p[0], y = p[1];
    for (const o of ovals) {
      const dx = x - o.x, dy = y - o.y, u = dx * ux + dy * uy, v = dy * ux - dx * uy;
      const t = (u / o.rx) ** 2 + (v / o.ry) ** 2;
      if (t >= 1) continue;
      // Even across the middle, so an eye or lip keeps its shape while it changes size.
      const w = smoothstep((1 - Math.sqrt(t)) / 0.72), mu = -u * o.across * w, mv = -v * o.down * w;
      p[0] += mu * ux - mv * uy;
      p[1] += mu * uy + mv * ux;
    }
  };
  return { apply, reach };
}

/** Rounds off corners between landmarks so the skin has no creases. */
function smoothRing(values) {
  for (let pass = 0; pass < 3; pass++) {
    const old = values.slice();
    for (let i = 0; i < STEPS; i++) {
      let sum = 0;
      for (let d = -5; d <= 5; d++) sum += old[(i + d + STEPS) % STEPS];
      values[i] = sum / 11;
    }
  }
}
