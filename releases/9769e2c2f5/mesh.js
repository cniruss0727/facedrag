// The picture on the home screen: a line-drawn face on a grid that bends when dragged, the
// way the app bends a photo.

const FACE = [
  // Outline, eyes, brows, nose, lips, as [x, y] with the face about 1 unit tall
  oval(0, 0, 0.36, 0.5, (x, y) => [y > 0 ? x * (1 - 0.32 * (y / 0.5) ** 2) : x, y]),
  oval(-0.15, -0.05, 0.07, 0.03), oval(0.15, -0.05, 0.07, 0.03),
  oval(-0.15, -0.05, 0.026, 0.026), oval(0.15, -0.05, 0.026, 0.026),
  curve([-0.24, -0.12], [-0.16, -0.18], [-0.07, -0.13]), curve([0.24, -0.12], [0.16, -0.18], [0.07, -0.13]),
  curve([-0.02, -0.03], [-0.03, 0.08], [-0.055, 0.13]), curve([-0.055, 0.13], [0, 0.18], [0.055, 0.13]),
  curve([-0.12, 0.27], [-0.03, 0.22], [0, 0.245]), curve([0, 0.245], [0.03, 0.22], [0.12, 0.27]),
  curve([-0.12, 0.27], [0, 0.36], [0.12, 0.27]), curve([-0.12, 0.27], [0, 0.29], [0.12, 0.27]),
];

function oval(cx, cy, rx, ry, shape = (x, y) => [x, y]) {
  return Array.from({ length: 73 }, (_, i) => {
    const a = i / 72 * 2 * Math.PI, [x, y] = shape(Math.cos(a) * rx, Math.sin(a) * ry);
    return [cx + x, cy + y];
  });
}
function curve(a, b, c) {
  return Array.from({ length: 17 }, (_, i) => {
    const t = i / 16;
    return [0, 1].map(k => (1 - t) ** 2 * a[k] + 2 * t * (1 - t) * b[k] + t * t * c[k]);
  });
}

export function startMesh(canvas) {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let request = 0, grab = null, pulls = [], width = 0, height = 0;

  const locate = event => {
    const box = canvas.getBoundingClientRect(), unit = height * 0.72;
    return [(event.clientX - box.left - width / 2) / unit, (event.clientY - box.top - height * 0.52) / unit];
  };
  canvas.addEventListener('pointerdown', event => {
    const p = locate(event);
    grab = { x: p[0], y: p[1], dx: 0, dy: 0, held: true };
    pulls = [...pulls.slice(-3), grab];
    try { canvas.setPointerCapture(event.pointerId); } catch { /* the finger already left */ }
  });
  canvas.addEventListener('pointermove', event => {
    if (!grab) return;
    const p = locate(event), limit = 0.2, dx = p[0] - grab.x, dy = p[1] - grab.y, s = Math.min(1, limit / (Math.hypot(dx, dy) || 1));
    grab.dx = dx * s; grab.dy = dy * s;
    if (still) draw(0);
  });
  canvas.onpointerup = canvas.onpointercancel = () => { if (grab) grab.held = false; grab = null; if (still) { pulls = []; draw(0); } };

  function draw(now) {
    const k = Math.min(devicePixelRatio || 1, 3), c = canvas.getContext('2d');
    width = canvas.clientWidth; height = canvas.clientHeight;
    if (!width || !height) return;
    if (canvas.width !== Math.round(width * k)) { canvas.width = Math.round(width * k); }
    if (canvas.height !== Math.round(height * k)) { canvas.height = Math.round(height * k); }
    const unit = height * 0.72;
    c.setTransform(unit * k, 0, 0, unit * k, width / 2 * k, height * 0.52 * k);
    c.clearRect(-9, -9, 18, 18);

    // Slowly slims the jaw and opens the eyes, then lets go.
    const breathe = still ? 0.6 : (1 - Math.cos(now / 1800)) / 2;
    const all = [...pulls, { x: -0.3, y: 0.28, dx: 0.045 * breathe, dy: -0.01 * breathe }, { x: 0.3, y: 0.28, dx: -0.045 * breathe, dy: -0.01 * breathe }];
    const bend = ([x, y]) => {
      let mx = x, my = y;
      for (const p of all) {
        const w = Math.exp(-((x - p.x) ** 2 + (y - p.y) ** 2) / 0.045);
        mx += p.dx * w; my += p.dy * w;
      }
      return [mx, my];
    };
    const line = (points, style, thick) => {
      c.beginPath();
      for (const p of points) c.lineTo(...bend(p));
      c.strokeStyle = style; c.lineWidth = thick / unit; c.lineJoin = c.lineCap = 'round';
      c.stroke();
    };
    const w = width / unit / 2 + 0.1, top = -0.8, bottom = 0.75, gap = 0.09;
    const steps = (from, to) => Array.from({ length: Math.ceil((to - from) / 0.03) + 1 }, (_, i) => from + i * 0.03);
    for (let x = -Math.ceil(w / gap) * gap; x <= w; x += gap) line(steps(top, bottom).map(y => [x, y]), '#ff7d9a3d', 1);
    for (let y = -Math.ceil(0.8 / gap) * gap; y <= bottom; y += gap) line(steps(-w, w).map(x => [x, y]), '#ff7d9a3d', 1);
    for (const part of FACE) line(part, '#fff2f4', 2.2);
  }

  function frame(now) {
    for (const p of pulls) if (!p.held) { p.dx *= 0.9; p.dy *= 0.9; }
    pulls = pulls.filter(p => p.held || Math.hypot(p.dx, p.dy) > 0.001);
    draw(now);
    request = requestAnimationFrame(frame);
  }
  const start = () => { cancelAnimationFrame(request); if (still) draw(0); else request = requestAnimationFrame(frame); };
  const stop = () => cancelAnimationFrame(request);
  new ResizeObserver(() => draw(performance.now())).observe(canvas);
  start();
  return { start, stop };
}
