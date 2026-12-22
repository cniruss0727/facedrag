import { startMesh } from './mesh.js';
import { findFaces, bounds, FEATURES, neutralFace } from './face.js';
import { Editor, makeCanvas, bestColorSpace } from './engine.js';
import { JpegWriter, colourProfile } from './save.js';

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// Editing happens on a copy of at most this size, because iPhones refuse canvases over about
// 16.7 million pixels. Saving goes back to the photo at its original size.
const MAX_SIDE = 4096, MAX_PIXELS = 16_000_000;
const PICK_RADIUS = 8;
const QUALITY = 100; // At most about 3/255 off per colour. A 24-megapixel photo takes some 14 MB.

const FEATURE_NAMES = {
  eyes: ['Eyes', 'smaller', 'bigger'], jaw: ['Jaw', 'slimmer', 'wider'], width: ['Width', 'narrower face', 'wider face'],
  chin: ['Chin', 'shorter', 'longer'], nose: ['Nose', 'narrower', 'wider'], lips: ['Lips', 'thinner', 'fuller'],
};
// name, hint, [smallest, usual, largest brush in points], usual strength
const TOOLS = {
  face: ['Face', ''],
  reshape: ['Reshape', 'Drag to push. Pull the jaw inward to slim it.', [15, 60, 140], 60],
  shrink: ['Shrink', 'Hold or drag to make an area smaller.', [15, 50, 130], 50],
  enlarge: ['Enlarge', 'Hold or drag to make an area bigger.', [15, 50, 130], 50],
  protect: ['Protect', 'Paint what reshaping shouldn’t move.', [10, 40, 130]],
  smooth: ['Smooth', 'Paint over skin, or smooth the whole face.', [10, 40, 120], 60],
  blemish: ['Blemish', 'Tap a spot. The circle should just cover it.', [6, 16, 40]],
  tone: ['Skin tone', 'Paint the picked color onto other skin.', [10, 35, 120], 60],
  restore: ['Restore', 'Rub to bring back the original.', [10, 45, 130], 70],
};
const GROUPS = {
  shape: ['face', 'reshape', 'shrink', 'enlarge', 'protect', 'restore'],
  skin: ['smooth', 'blemish', 'tone', 'restore'],
};

let editor = null, canvas = null;
let settings = {}, group = 'shape', lastTool = {}, picking = false, comparing = false;
let view = { zoom: 1, x: 0, y: 0 };
let feature = 'eyes', faceIndex = 0, faceStatus = ''; // '', 'finding' or 'failed'
let result = null; // { url, file } of the photo in the save sheet

// MARK: Opening and closing

$('file').addEventListener('change', async event => {
  const file = event.target.files[0];
  if (!file) return;
  $('error').textContent = '';
  $('choose').classList.add('busy');
  $('choose').firstElementChild.textContent = 'Opening…';
  try {
    open(await decode(file));
  } catch (error) {
    console.error(error);
    close();
    $('error').textContent = error.message.startsWith('This browser') ? error.message
      : `That photo couldn’t be opened. (${file.type || 'unknown type'}, ${(file.size / 1e6).toFixed(1)} MB: ${error.message || error.name})`;
  }
  // Only now: Safari may drop the picked file once the field is emptied.
  event.target.value = '';
  $('choose').classList.remove('busy');
  $('choose').firstElementChild.textContent = 'Choose photo';
});

async function decode(file) {
  const image = new Image(), url = URL.createObjectURL(file);
  let keep = false;
  try {
    // Not image.decode(), which can refuse big photos that load without trouble.
    await new Promise((done, fail) => {
      image.onload = done;
      image.onerror = () => fail(new Error('this picture format can’t be read'));
      image.src = url;
    });
    const { naturalWidth: w, naturalHeight: h } = image;
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h)));
    if (!w || !h) throw new Error('the picture is empty');
    const photo = makeCanvas(w * scale, h * scale, bestColorSpace());
    if (!photo.context) throw new Error('not enough memory, close other apps and try again');
    photo.context.fillStyle = '#fff'; // Transparent pictures get a white background.
    photo.context.fillRect(0, 0, photo.width, photo.height);
    photo.context.imageSmoothingQuality = 'high';
    photo.context.drawImage(image, 0, 0, photo.width, photo.height);
    if (scale < 1) {
      photo.full = { image, width: w, height: h, close: () => { image.src = ''; URL.revokeObjectURL(url); } };
      keep = true;
    }
    return photo;
  } finally {
    if (!keep) URL.revokeObjectURL(url);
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
  view = { zoom: 1, x: 0, y: 0 };
  settings = {};
  group = 'shape';
  lastTool = { shape: 'reshape', skin: 'smooth' };
  feature = 'eyes';
  faceIndex = 0;
  faceStatus = '';
  mesh.stop();
  selectTool('reshape');
  resize();
  viewChanged();
  // Knowing where the face is lets Smooth and Skin tone leave eyes, brows and lips alone.
  setTimeout(() => { if (editor && !editor.faces && !faceStatus) detect(); }, 600);
}

function close() {
  const old = editor;
  editor = null;
  old?.renderer.dispose();
  canvas?.remove();
  canvas = null;
  $('editor').hidden = true;
  $('home').hidden = false;
  mesh.start();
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
for (const id in GROUPS) $('group-' + id).onclick = () => { group = id; selectTool(lastTool[id]); };

function selectTool(tool) {
  if (!GROUPS[group].includes(tool)) group = Object.keys(GROUPS).find(id => GROUPS[id].includes(tool));
  lastTool[group] = tool;
  editor.tool = tool;
  picking = tool === 'tone' && !editor.toneColor;
  const [, , range, usual] = TOOLS[tool];
  if (range) {
    [$('size').min, , $('size').max] = range;
    $('size').value = settings[tool]?.size ?? range[1];
  }
  $('strength').disabled = !usual;
  $('strength').value = settings[tool]?.strength ?? usual ?? 100;
  editor.strength = $('strength').value / 100;
  if (tool === 'face' && !editor.faces && faceStatus !== 'finding') detect();
  refresh();
  showHint();
}

function refresh() {
  const { tool, toneColor } = editor;
  for (const id in GROUPS) $('group-' + id).setAttribute('aria-pressed', id === group);
  for (const id in TOOLS) {
    $('tool-' + id).hidden = !GROUPS[group].includes(id);
    $('tool-' + id).setAttribute('aria-pressed', id === tool);
  }
  $('undo').disabled = !editor.undoStack.length;
  $('redo').disabled = !editor.redoStack.length;
  $('wholeFace').hidden = tool !== 'smooth' || !editor.faces?.length;
  $('wholeFace').textContent = editor.faces?.length > 1 ? 'Smooth all faces' : 'Smooth whole face';
  $('unlock').hidden = tool !== 'protect' || !editor.field.hasProtection;
  $('picker').hidden = tool !== 'tone';
  $('picker').classList.toggle('on', picking);
  $('picker').lastElementChild.textContent = picking ? 'Touch a color' : 'Change color';
  if (toneColor) $('picker').firstElementChild.style.background = cssColor(toneColor);
  else $('picker').firstElementChild.removeAttribute('style');
  refreshFace();
  for (const id of ['size', 'strength', 'amount']) paintSlider(id);
  $('sizeValue').textContent = $('size').value;
  $('strengthValue').textContent = $('strength').disabled ? '–' : $('strength').value;
}

/** Fills the track up to the thumb, or out from the middle. */
function paintSlider(id) {
  const input = $(id), at = (input.value - input.min) / (input.max - input.min);
  // The thumb's centre stops half its width short of each end.
  const edge = `calc(${at * 100}% + ${(0.5 - at) * 28}px)`;
  const middle = input.classList.contains('middle');
  input.style.setProperty('--from', !middle ? '0%' : at < 0.5 ? edge : '50%');
  input.style.setProperty('--to', middle && at < 0.5 ? '50%' : edge);
}

let hintTimer = 0;
/** Says what the tool does, then gets out of the way. */
function showHint() {
  const { tool } = editor, busy = tool === 'face' && (faceStatus || !editor.faces?.length);
  const text = tool === 'face' ? faceHint() : picking ? 'Touch the skin color you want to copy.' : TOOLS[tool][1];
  $('hint').textContent = text;
  $('hint').classList.toggle('show', !!text);
  clearTimeout(hintTimer);
  if (!busy && !picking) hintTimer = setTimeout(hideHint, 3500);
}
function hideHint() { $('hint').classList.remove('show'); }

const cssColor = c => `color(${editor.photo.colorSpace} ${c.map(v => v.toFixed(4)).join(' ')})`;
const brushRadius = () => +$('size').value;

$('undo').onclick = () => { editor.undo(); refresh(); redraw(); };
$('redo').onclick = () => { editor.redo(); refresh(); redraw(); };
$('unlock').onclick = () => { editor.clearProtection(); refresh(); redraw(); };
$('wholeFace').onclick = () => { editor.smoothFaces(); refresh(); redraw(); };
$('picker').onclick = () => { picking = !picking; refresh(); showHint(); };
$('fit').onclick = () => { view = { zoom: 1, x: 0, y: 0 }; viewChanged(); };

function remember(change) { settings[editor.tool] = { ...settings[editor.tool], ...change }; }
$('strength').oninput = () => {
  editor.strength = $('strength').value / 100;
  remember({ strength: $('strength').value });
  refresh();
};
$('size').oninput = () => {
  remember({ size: $('size').value });
  refresh();
  showRing(canvas.clientWidth / 2, canvas.clientHeight / 2, brushRadius());
};
for (const type of ['change', 'pointerup', 'touchend', 'blur']) $('size').addEventListener(type, () => { $('ring').hidden = true; });

function compare(on) {
  comparing = on;
  $('compare').classList.toggle('on', on);
  if (on) { $('hint').textContent = 'Original'; $('hint').classList.add('show'); clearTimeout(hintTimer); } else hideHint();
  redraw();
}
$('compare').onpointerdown = event => {
  compare(true);
  try { $('compare').setPointerCapture(event.pointerId); } catch { /* the finger already left */ }
};
$('compare').onpointerup = $('compare').onpointercancel = () => compare(false);
$('compare').onkeydown = event => { if (event.key === ' ' && !event.repeat) compare(true); };
$('compare').onkeyup = $('compare').onblur = () => { if (comparing) compare(false); };

// MARK: Face sliders

for (const name of FEATURES) {
  const button = document.createElement('button');
  button.id = 'feature-' + name;
  button.textContent = FEATURE_NAMES[name][0];
  button.onclick = () => { feature = name; button.scrollIntoView({ block: 'nearest', inline: 'nearest' }); refresh(); showHint(); };
  $('features').append(button);
}

async function detect() {
  const mine = editor;
  const update = () => { refresh(); redraw(); if (mine.tool === 'face') showHint(); };
  faceStatus = 'finding';
  update();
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
  update();
}

function faceHint() {
  if (faceStatus === 'finding') return 'Finding faces… The first time takes longer.';
  if (faceStatus === 'failed') return 'Face detection couldn’t load. Check your connection.';
  if (!editor.faces?.length) return 'No face found. You can still use the finger tools.';
  if (editor.faces.length > 1) return 'Tap a face to choose it, then move the slider.';
  const [, less, more] = FEATURE_NAMES[feature];
  return `Left for ${less}, right for ${more}.`;
}

function refreshFace() {
  const on = editor.tool === 'face', face = editor.faces?.[faceIndex];
  $('faceControls').hidden = !on;
  $('brushControls').hidden = on;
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
  hideHint();
  let value = +$('amount').value;
  if (Math.abs(value) < 4) value = 0; // Easy to get back to exactly nothing.
  editor.setFeature(faceIndex, feature, value / 100);
  $('amountValue').textContent = value;
  paintSlider('amount');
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
    editor.renderer.draw({ x: r.x * k, y: r.y * k, width: r.width * k, height: r.height * k }, comparing, loupe(r, k));
  });
}

// MARK: Magnifier, so the finger doesn't hide what it is editing

const LOUPE = 116;
let loupePoint = null;

function showLoupe(event, p, radius) {
  if (event.pointerType !== 'touch') return;
  const left = !(p.x < LOUPE + 60 && p.y < LOUPE + 60); // Moves aside when the finger comes near.
  const magnify = clamp(LOUPE * 0.33 / radius, 0.6, 2.5);
  loupePoint = { x: p.x, y: p.y, magnify, left: left ? 12 : canvas.clientWidth - LOUPE - 12 };
  $('loupe').style.transform = `translate(${loupePoint.left}px, 12px)`;
  const dot = $('loupe').firstElementChild;
  dot.style.width = dot.style.height = radius * magnify * 2 + 'px';
  $('loupe').hidden = false;
  redraw();
}

function loupe(r, k) {
  if (!loupePoint) return null;
  const { x, y, magnify: m, left } = loupePoint, half = LOUPE / 2;
  return { x: left * k, y: 12 * k, size: LOUPE * k,
    rect: { x: (half - (x - r.x) * m) * k, y: (half - (y - r.y) * m) * k, width: r.width * m * k, height: r.height * m * k } };
}

/** After any zoom or pan. */
function viewChanged() {
  limitPan();
  placeFaceMark();
  $('fit').hidden = view.zoom < 1.05;
  $('fit').textContent = view.zoom.toFixed(1) + '×';
  redraw();
}

function resize() {
  if (!canvas) return;
  const k = Math.min(devicePixelRatio || 1, 3);
  canvas.width = Math.max(1, Math.round(canvas.clientWidth * k));
  canvas.height = Math.max(1, Math.round(canvas.clientHeight * k));
  viewChanged();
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
  hideHint();
  if (fingers.size === 1 && mode === 'idle') {
    if (editor.tool === 'face') {
      mode = 'choosing';
      last = p;
    } else if (picking) {
      mode = 'picking';
      pick(event, p);
    } else {
      mode = 'editing';
      last = p;
      editor.beginStroke();
      dragTo(p); // Lets a single tap paint a spot.
      showRing(p.x, p.y, brushRadius());
      showLoupe(event, p, brushRadius());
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
    showLoupe(event, p, brushRadius());
  } else if (mode === 'picking') {
    pick(event, p);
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
    showHint();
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

function pick(event, p) {
  editor.pickTone(...toCell(p), PICK_RADIUS * cellsPerPoint());
  showRing(p.x, p.y, PICK_RADIUS);
  showLoupe(event, p, PICK_RADIUS);
  if (!editor.toneColor) return;
  const swatch = $('swatch');
  swatch.style.background = cssColor(editor.toneColor);
  // Beside the finger, where it can be seen.
  swatch.style.transform = `translate(${p.x - 30}px, ${(p.y > 110 ? p.y - 75 : p.y + 75) - 30}px)`;
  swatch.hidden = false;
}

function hideMarkers() {
  $('ring').hidden = $('swatch').hidden = $('loupe').hidden = true;
  if (loupePoint) { loupePoint = null; redraw(); }
}

function measurePinch() {
  const [a, b] = fingers.values();
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)) };
}

function navigate(from, to, magnify) {
  const zoom = clamp(view.zoom * magnify, 1, 10), ratio = zoom / view.zoom;
  const cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2;
  // Keep the spot between the fingers under the fingers.
  view = { zoom, x: to.x - cx - (from.x - cx - view.x) * ratio, y: to.y - cy - (from.y - cy - view.y) * ratio };
  viewChanged();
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
  $('editor').inert = true; // No edits or closing halfway through.
  await new Promise(done => setTimeout(done, 30)); // Lets the button repaint before the heavy work.
  try {
    const { blob, width, height, original } = await makeFile();
    redraw();
    if (!blob) throw new Error('No image data');
    result = { url: URL.createObjectURL(blob), file: new File([blob], 'Lissome.jpg', { type: 'image/jpeg' }) };
    const canShare = !!navigator.canShare?.({ files: [result.file] });
    $('result').src = $('download').href = result.url;
    $('share').hidden = !canShare;
    $('download').hidden = canShare;
    $('saveHint').textContent = canShare
      ? 'Then choose “Save Image”. Your original photo isn’t changed.'
      : 'On an iPhone, press and hold the picture, then choose “Save to Photos”.';
    $('resultSize').textContent = `${width} × ${height}, ${original ? 'original size' : 'smaller than the original'}, ${(blob.size / 1e6).toFixed(1)} MB`;
  } catch (error) {
    console.error(error);
    $('result').removeAttribute('src');
    $('resultSize').textContent = '';
    $('share').hidden = $('download').hidden = true;
    $('saveHint').textContent = 'The photo couldn’t be saved. Close other apps and try again.';
  }
  $('saveSheet').querySelector('h2').textContent = result ? 'Your photo is ready' : 'Something went wrong';
  $('editor').inert = false;
  $('saveSheet').showModal();
  $('save').disabled = false;
  $('save').textContent = 'Save';
};

async function makeFile() {
  const { renderer, photo } = editor, { width, height } = photo.full ?? photo;
  try {
    const sample = makeCanvas(1, 1, photo.colorSpace);
    sample.context.fillRect(0, 0, 1, 1);
    const profile = await colourProfile(sample.canvas);
    if (photo.colorSpace !== 'srgb' && !profile.length) throw new Error('No colour profile');
    const jpeg = new JpegWriter(width, height, QUALITY, profile);
    await renderer.exportOriginal((pixels, rows) => jpeg.add(pixels, rows),
      part => { $('save').textContent = `Saving ${Math.round(part * 100)}%`; });
    return { blob: jpeg.finish(), width, height, original: true };
  } catch (error) {
    console.error(error); // Better a smaller photo than none.
    const output = renderer.export(), size = { width: output.width, height: output.height };
    const blob = await new Promise(done => output.toBlob(done, 'image/jpeg', 0.97));
    output.width = output.height = 0;
    return { blob, ...size, original: !photo.full };
  }
}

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

// MARK: Home and installing

const mesh = startMesh($('mesh'));

if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) $('install').hidden = true;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
