import { findFaces, bounds, FEATURES, neutralFace } from './face.js';
import { Editor, makeCanvas, bestColorSpace } from './engine.js';

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// iPhones refuse canvases over about 16.7 million pixels.
const MAX_SIDE = 4096, MAX_PIXELS = 16_000_000;
const PICK_RADIUS = 8;

const FEATURE_NAMES = {
  eyes: ['Eyes', 'smaller', 'bigger'], jaw: ['Jaw', 'slimmer', 'wider'], width: ['Width', 'narrower face', 'wider face'],
  chin: ['Chin', 'shorter', 'longer'], nose: ['Nose', 'narrower', 'wider'], lips: ['Lips', 'thinner', 'fuller'],
};
const TOOLS = {
  face: ['Face', ''],
  reshape: ['Reshape', 'Drag to push. Pull the jaw inward to slim it.'],
  shrink: ['Shrink', 'Hold or drag over an area to make it smaller.'],
  enlarge: ['Enlarge', 'Hold or drag over an area to make it bigger.'],
  smooth: ['Smooth', 'Paint over skin to soften it.'],
  blemish: ['Blemish', 'Tap a spot. Make the circle just bigger than it.'],
  tone: ['Skin tone', 'Paint the picked color onto other skin.'],
  restore: ['Restore', 'Rub away finger reshaping, smoothing and skin tone.'],
  protect: ['Protect', 'Paint areas that reshaping shouldn’t move.'],
};

let editor = null, canvas = null;
let sizes = {}, picking = false, comparing = false;
let view = { zoom: 1, x: 0, y: 0 };
let feature = 'eyes', faceIndex = 0, faceStatus = ''; // '', 'finding' or 'failed'
let result = null; // { url, file } of the photo in the save sheet

// MARK: Opening and closing

$('file').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  $('error').textContent = '';
  $('choose').classList.add('busy');
  $('choose').firstElementChild.textContent = 'Opening…';
  try {
    open(await decode(file));
  } catch (error) {
    console.error(error);
    close();
    $('error').textContent = error.message.startsWith('This browser') ? error.message : 'That photo couldn’t be opened. Try another one.';
  }
  $('choose').classList.remove('busy');
  $('choose').firstElementChild.textContent = 'Choose photo';
});

async function decode(file) {
  const image = new Image(), url = URL.createObjectURL(file);
  try {
    image.src = url;
    await image.decode();
    const { naturalWidth: w, naturalHeight: h } = image;
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)));
    const photo = makeCanvas(w * scale, h * scale, bestColorSpace());
    photo.context.fillStyle = '#fff'; // Transparent pictures get a white background.
    photo.context.fillRect(0, 0, photo.width, photo.height);
    photo.context.imageSmoothingQuality = 'high';
    photo.context.drawImage(image, 0, 0, photo.width, photo.height);
    return photo;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function open(photo) {
  canvas = document.createElement('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Photo being edited');
  canvas.addEventListener('webglcontextlost', event => event.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => { editor?.renderer.setUp(); redraw(); });
  $('stage').prepend(canvas);
  $('home').hidden = true;
  $('editor').hidden = false;
  editor = new Editor(canvas, photo);
  editor.strength = +$('strength').value;
  view = { zoom: 1, x: 0, y: 0 };
  sizes = {};
  feature = 'eyes';
  faceIndex = 0;
  faceStatus = '';
  selectTool('reshape');
  resize();
}

function close() {
  const old = editor;
  editor = null;
  old?.renderer.dispose();
  canvas?.remove();
  canvas = null;
  $('editor').hidden = true;
  $('home').hidden = false;
}

$('close').onclick = () => editor.unsaved ? $('discardSheet').showModal() : close();
$('discard').onclick = () => { $('discardSheet').close(); close(); };
$('keep').onclick = () => $('discardSheet').close();
addEventListener('beforeunload', event => { if (editor?.unsaved) event.preventDefault(); });

// MARK: Controls

for (const [id, [name]] of Object.entries(TOOLS)) {
  const button = document.createElement('button');
  button.id = 'tool-' + id;
  button.innerHTML = `<svg><use href="#i-${id}"/></svg>${name}`;
  button.onclick = () => selectTool(id);
  $('tools').append(button);
}

function selectTool(tool) {
  editor.tool = tool;
  picking = tool === 'tone' && !editor.toneColor;
  const small = tool === 'blemish';
  $('size').min = small ? 6 : 15;
  $('size').max = small ? 40 : 130;
  $('size').value = sizes[tool] ?? (small ? 16 : 55);
  $('strength').disabled = tool === 'protect' || small;
  if (tool === 'face' && !editor.faces && faceStatus !== 'finding') detect();
  $('tool-' + tool).scrollIntoView({ block: 'nearest', inline: 'nearest' });
  refresh();
}

function refresh() {
  const { tool, toneColor } = editor;
  for (const id in TOOLS) $('tool-' + id).setAttribute('aria-pressed', id === tool);
  $('hint').textContent = picking ? 'Touch the skin color you want to copy.' : tool === 'face' ? faceHint() : TOOLS[tool][1];
  refreshFace();
  $('undo').disabled = !editor.undoStack.length;
  $('redo').disabled = !editor.redoStack.length;
  $('unlock').hidden = tool !== 'protect' || !editor.field.hasProtection;
  $('picker').hidden = tool !== 'tone';
  $('picker').classList.toggle('on', picking);
  if (toneColor) $('picker').firstElementChild.style.background = cssColor(toneColor);
  else $('picker').firstElementChild.removeAttribute('style');
}

// MARK: Face sliders

for (const name of FEATURES) {
  const button = document.createElement('button');
  button.id = 'feature-' + name;
  button.textContent = FEATURE_NAMES[name][0];
  button.onclick = () => { feature = name; button.scrollIntoView({ block: 'nearest', inline: 'nearest' }); refresh(); };
  $('features').append(button);
}

async function detect() {
  const mine = editor;
  faceStatus = 'finding';
  refresh();
  // Let the message appear first: finding faces keeps the page busy for a moment.
  await new Promise(done => setTimeout(done, 50));
  try {
    const faces = await findFaces(mine.photo.canvas);
    if (editor !== mine) return; // The photo was closed meanwhile.
    mine.setFaces(faces);
    faceStatus = '';
  } catch (error) {
    console.error(error);
    if (editor !== mine) return;
    faceStatus = 'failed';
  }
  refresh();
}

function faceHint() {
  if (faceStatus === 'finding') return 'The first time takes a little longer.';
  if (faceStatus === 'failed') return 'Face detection couldn’t load. Check your connection.';
  if (!editor.faces?.length) return 'No face found. You can still use the finger tools.';
  if (editor.faces.length > 1) return 'Tap a face to choose it.';
  const [, less, more] = FEATURE_NAMES[feature];
  return `Left for ${less}, right for ${more}.`;
}

function refreshFace() {
  const on = editor.tool === 'face', face = editor.faces?.[faceIndex];
  $('faceControls').hidden = !on;
  for (const label of document.querySelectorAll('.brush')) label.hidden = on;
  $('finding').hidden = !on || faceStatus !== 'finding';
  $('retry').hidden = !on || faceStatus !== 'failed';
  $('resetFace').hidden = !on || !face || Object.values(face.settings).every(v => v === 0);
  $('amount').disabled = !face;
  const settings = face?.settings ?? neutralFace();
  for (const name of FEATURES) {
    $('feature-' + name).disabled = !face;
    $('feature-' + name).setAttribute('aria-pressed', name === feature);
    $('feature-' + name).classList.toggle('changed', settings[name] !== 0);
  }
  $('amountName').textContent = FEATURE_NAMES[feature][0];
  $('amount').value = Math.round(settings[feature] * 100);
  $('amountValue').textContent = $('amount').value;
  placeFaceMark();
}

/** With several people in the photo, frames the one the sliders act on. */
function placeFaceMark() {
  const show = editor.tool === 'face' && editor.faces?.length > 1;
  $('faceMark').hidden = !show;
  if (!show) return;
  const b = bounds(editor.faces[faceIndex].points), r = photoRect(), k = r.width / editor.field.width, size = b.size * k * 1.15;
  $('faceMark').style.width = $('faceMark').style.height = size + 'px';
  $('faceMark').style.transform = `translate(${r.x + (b.x + 0.5) * k - size / 2}px, ${r.y + (b.y + 0.5) * k - size / 2}px)`;
}

function chooseFace(p) {
  if (!(editor.faces?.length > 1)) return;
  const [x, y] = toCell(p);
  const gaps = editor.faces.map(face => { const b = bounds(face.points); return Math.hypot(b.x - x, b.y - y) / b.size; });
  const nearest = gaps.indexOf(Math.min(...gaps));
  if (gaps[nearest] < 0.8) { faceIndex = nearest; refresh(); }
}

$('amount').oninput = () => {
  let value = +$('amount').value;
  if (Math.abs(value) < 4) value = 0; // Easy to get back to exactly nothing.
  editor.setFeature(faceIndex, feature, value / 100);
  $('amountValue').textContent = value;
  needsFace = true;
  redraw();
};
$('amount').onchange = () => { editor.endFaceChange(); refresh(); };
$('retry').onclick = detect;
$('resetFace').onclick = () => {
  for (const name of FEATURES) editor.setFeature(faceIndex, name, 0);
  editor.endFaceChange();
  needsFace = true;
  refresh();
  redraw();
};

const cssColor = c => `color(${editor.photo.colorSpace} ${c.map(v => v.toFixed(4)).join(' ')})`;
const brushRadius = () => +$('size').value;

$('undo').onclick = () => { editor.undo(); refresh(); redraw(); };
$('redo').onclick = () => { editor.redo(); refresh(); redraw(); };
$('unlock').onclick = () => { editor.clearProtection(); refresh(); redraw(); };
$('picker').onclick = () => { picking = !picking; refresh(); };
$('strength').oninput = () => { editor.strength = +$('strength').value; };
$('size').oninput = () => {
  sizes[editor.tool] = brushRadius();
  showRing(canvas.clientWidth / 2, canvas.clientHeight / 2, brushRadius());
};
for (const type of ['change', 'pointerup', 'touchend', 'blur']) $('size').addEventListener(type, () => { $('ring').hidden = true; });

function compare(on) {
  comparing = on;
  $('compare').classList.toggle('on', on);
  redraw();
}
$('compare').onpointerdown = event => {
  compare(true);
  try { $('compare').setPointerCapture(event.pointerId); } catch { /* the finger already left */ }
};
$('compare').onpointerup = $('compare').onpointercancel = () => compare(false);
$('compare').onkeydown = event => { if (event.key === ' ' && !event.repeat) compare(true); };
$('compare').onkeyup = $('compare').onblur = () => { if (comparing) compare(false); };

// MARK: Drawing

let frameRequest = 0, needsUpload = false, needsFace = false;

function redraw(upload = false) {
  needsUpload ||= upload;
  frameRequest ||= requestAnimationFrame(() => {
    frameRequest = 0;
    if (!editor || editor.renderer.gl.isContextLost()) return;
    if (needsUpload) editor.uploadStroke();
    if (needsFace) editor.uploadFace();
    needsUpload = needsFace = false;
    const r = photoRect(), k = canvas.width / canvas.clientWidth;
    editor.renderer.draw({ x: r.x * k, y: r.y * k, width: r.width * k, height: r.height * k }, comparing);
  });
}

function resize() {
  if (!canvas) return;
  const k = Math.min(devicePixelRatio || 1, 3);
  canvas.width = Math.max(1, Math.round(canvas.clientWidth * k));
  canvas.height = Math.max(1, Math.round(canvas.clientHeight * k));
  limitPan();
  placeFaceMark();
  redraw();
}
new ResizeObserver(resize).observe($('stage'));

function fittedSize() {
  const { width, height } = editor.photo, s = Math.min(canvas.clientWidth / width, canvas.clientHeight / height);
  return [width * s, height * s];
}

function photoRect() {
  const [w, h] = fittedSize(), width = w * view.zoom, height = h * view.zoom;
  return { x: (canvas.clientWidth - width) / 2 + view.x, y: (canvas.clientHeight - height) / 2 + view.y, width, height };
}

const cellsPerPoint = () => editor.field.width / photoRect().width;

function toCell(p) {
  const r = photoRect(), k = cellsPerPoint();
  return [(p.x - r.x) * k - 0.5, (p.y - r.y) * k - 0.5];
}

function showRing(x, y, radius) {
  const ring = $('ring');
  ring.style.width = ring.style.height = radius * 2 + 'px';
  ring.style.transform = `translate(${x - radius}px, ${y - radius}px)`;
  ring.hidden = false;
}

// MARK: Touches. One finger edits, two fingers zoom and pan.

const fingers = new Map();
let mode = 'idle', last = null, pinch = null, holdRequest = 0;

const position = event => {
  const box = $('stage').getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
};

$('stage').addEventListener('pointerdown', event => {
  if (!editor || event.button > 0) return;
  event.preventDefault();
  try { $('stage').setPointerCapture(event.pointerId); } catch { /* the finger already left */ }
  const p = position(event);
  fingers.set(event.pointerId, p);
  if (fingers.size === 1 && mode === 'idle') {
    if (editor.tool === 'face') {
      mode = 'choosing';
      last = p;
    } else if (picking) {
      mode = 'picking';
      pick(p);
    } else {
      mode = 'editing';
      last = p;
      editor.beginStroke();
      dragTo(p); // Lets a single tap paint a spot.
      showRing(p.x, p.y, brushRadius());
      startHold();
    }
  } else if (fingers.size >= 2) {
    if (mode === 'editing') { stopHold(); editor.cancelStroke(); redraw(); }
    hideMarkers();
    mode = 'navigating';
    pinch = measurePinch();
  }
});

$('stage').addEventListener('pointermove', event => {
  if (!fingers.has(event.pointerId)) return;
  const p = position(event);
  fingers.set(event.pointerId, p);
  if (mode === 'editing') {
    const moves = event.getCoalescedEvents?.() ?? [];
    for (const move of moves.length ? moves : [event]) dragTo(position(move));
    showRing(p.x, p.y, brushRadius());
  } else if (mode === 'picking') {
    pick(p);
  } else if (mode === 'navigating' && fingers.size >= 2) {
    const next = measurePinch();
    navigate(pinch, next, next.spread / pinch.spread);
    pinch = next;
  }
});

function lift(event, cancelled) {
  if (!fingers.delete(event.pointerId)) return;
  if (mode === 'editing') {
    stopHold();
    if (cancelled) editor.cancelStroke();
    else {
      if (editor.tool === 'blemish') editor.heal(...toCell(last), brushRadius() * cellsPerPoint());
      editor.endStroke();
    }
    refresh();
    redraw(true);
  } else if (mode === 'picking' && !cancelled && editor.toneColor) {
    picking = false;
    refresh();
  }
  if (mode === 'choosing' && !cancelled) chooseFace(last);
  hideMarkers();
  // After a pinch, a finger left on the glass must not start editing.
  if (!fingers.size) mode = 'idle';
  else if (fingers.size >= 2) pinch = measurePinch();
}
$('stage').addEventListener('pointerup', event => lift(event, false));
$('stage').addEventListener('pointercancel', event => lift(event, true));

function dragTo(p) {
  editor.drag(...toCell(last), ...toCell(p), brushRadius() * cellsPerPoint());
  last = p;
  redraw(true);
}

function startHold() {
  let before = performance.now();
  const tick = now => {
    const seconds = clamp((now - before) / 1000, 0, 1 / 20);
    before = now;
    if (editor.hold(...toCell(last), brushRadius() * cellsPerPoint(), seconds)) redraw(true);
    holdRequest = requestAnimationFrame(tick);
  };
  holdRequest = requestAnimationFrame(tick);
}
function stopHold() { cancelAnimationFrame(holdRequest); }

function pick(p) {
  editor.pickTone(...toCell(p), PICK_RADIUS * cellsPerPoint());
  showRing(p.x, p.y, PICK_RADIUS);
  if (!editor.toneColor) return;
  const swatch = $('swatch');
  swatch.style.background = cssColor(editor.toneColor);
  // Beside the finger, where it can be seen.
  swatch.style.transform = `translate(${p.x - 30}px, ${(p.y > 110 ? p.y - 75 : p.y + 75) - 30}px)`;
  swatch.hidden = false;
}

function hideMarkers() { $('ring').hidden = $('swatch').hidden = true; }

function measurePinch() {
  const [a, b] = fingers.values();
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)) };
}

function navigate(from, to, magnify) {
  const zoom = clamp(view.zoom * magnify, 1, 10), ratio = zoom / view.zoom;
  const cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2;
  // Keep the spot between the fingers under the fingers.
  view = { zoom, x: to.x - cx - (from.x - cx - view.x) * ratio, y: to.y - cy - (from.y - cy - view.y) * ratio };
  limitPan();
  placeFaceMark();
  redraw();
}

function limitPan() {
  const [w, h] = fittedSize();
  const x = Math.max(0, (w * view.zoom - canvas.clientWidth) / 2), y = Math.max(0, (h * view.zoom - canvas.clientHeight) / 2);
  view.x = clamp(view.x, -x, x);
  view.y = clamp(view.y, -y, y);
}

// On a computer, scroll or trackpad-pinch to zoom.
$('stage').addEventListener('wheel', event => {
  event.preventDefault();
  if (editor && mode === 'idle') { const p = position(event); navigate(p, p, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002))); }
}, { passive: false });
// Safari would otherwise zoom the whole page.
for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, event => event.preventDefault());
$('stage').addEventListener('touchstart', event => event.preventDefault(), { passive: false });
$('stage').addEventListener('contextmenu', event => event.preventDefault());

// MARK: Saving

$('save').onclick = async () => {
  $('save').disabled = true;
  $('save').textContent = 'Saving…';
  await new Promise(done => setTimeout(done, 30)); // Lets the button repaint before the heavy work.
  try {
    const output = editor.renderer.export();
    const blob = await new Promise(done => output.toBlob(done, 'image/jpeg', 0.95));
    output.width = output.height = 0;
    redraw();
    if (!blob) throw new Error('No image data');
    result = { url: URL.createObjectURL(blob), file: new File([blob], 'FaceDrag.jpg', { type: 'image/jpeg' }) };
    const canShare = !!navigator.canShare?.({ files: [result.file] });
    $('result').src = $('download').href = result.url;
    $('share').hidden = !canShare;
    $('download').hidden = canShare;
    $('saveHint').textContent = canShare
      ? 'Then choose “Save Image”. Your original photo isn’t changed.'
      : 'On an iPhone, press and hold the picture, then choose “Save to Photos”.';
  } catch (error) {
    console.error(error);
    $('result').removeAttribute('src');
    $('share').hidden = $('download').hidden = true;
    $('saveHint').textContent = 'The photo couldn’t be saved. Close other apps and try again.';
  }
  $('saveSheet').querySelector('h2').textContent = result ? 'Your photo is ready' : 'Something went wrong';
  $('saveSheet').showModal();
  $('save').disabled = false;
  $('save').textContent = 'Save';
};

// A separate tap, because iPhones only open the share sheet straight from one.
$('share').onclick = async () => {
  try {
    await navigator.share({ files: [result.file] });
    if (editor) editor.unsaved = false;
  } catch (error) {
    if (error.name !== 'AbortError') $('saveHint').textContent = 'Press and hold the picture, then choose “Save to Photos”.';
  }
};
$('download').onclick = () => { editor.unsaved = false; };
$('done').onclick = () => $('saveSheet').close();
$('saveSheet').addEventListener('close', () => {
  if (result) URL.revokeObjectURL(result.url);
  result = null;
  $('result').removeAttribute('src');
});

// MARK: Installing

if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) $('install').hidden = true;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
