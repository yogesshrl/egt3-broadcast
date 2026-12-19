import { connectFeed, el, setText, fmtLap, carNo } from './feed.js';
import { CHANNELS, gridSize, resample, delta, ticks, toCsv } from './teldata.js';

const $ = (id) => document.getElementById(id);
const COLORS = ['var(--s0)', 'var(--s1)', 'var(--s2)']; // a lap keeps its colour while it's selected
const svg = (tag, attrs, text) => {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
};

// Lists are redrawn when laps come in. A redraw between pressing and releasing a button would swallow the click.
let pressed = false;
let waiting = null;
addEventListener('pointerdown', () => { pressed = true; }, true);
for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, () => setTimeout(() => { pressed = false; waiting?.(); waiting = null; }, 0), true);
const whenFree = (fn) => { if (pressed) waiting = fn; else fn(); };

// ------------------------------------------------------------------ recording

let status = null;
let shownLaps = '';
const feed = connectFeed((m) => {
  if (m.type === 'telemetry') onStatus(m);
  if (m.type === 'tel-live') drawLive(m.cars);
}, (up) => {
  if (up) return;
  $('rec').disabled = true;
  $('liveBox').hidden = true;
  setText($('recText'), 'Not connected to the eGT3 server. Trying again...');
}, '?role=telemetry');

$('rec').onclick = () => feed.send({ type: 'tel-ask', on: !status.on });

function onStatus(m) {
  status = m;
  $('rec').disabled = false;
  $('rec').classList.toggle('on', m.on);
  setText($('rec'), m.on ? 'STOP RECORDING' : 'RECORD ALL DRIVERS');
  $('recText').className = m.error ? 'err' : '';
  setText($('recText'), statusText(m));
  if (!m.on || !m.receiving) $('liveBox').hidden = true;
  const key = `${m.on}|${m.session}|${m.laps}`;
  if (key !== shownLaps) { shownLaps = key; loadSessions(); }
}

function statusText(m) {
  if (m.error) return `Telemetry problem: ${m.error}`;
  if (!m.on) return 'One click records every car in the session until you stop it.';
  if (!m.receiving) return 'On. Waiting for cars (it pauses during replays and while AC is paused or closed).';
  const last = m.last ? ` Last: ${m.last.name}, lap ${m.last.lap}, ${fmtLap(m.last.ms)}.` : ' A lap is saved when the driver completes it.';
  return `${m.cars} cars, ${m.laps} laps saved this session.${last}`;
}

// ------------------------------------------------------------------ live values

const liveRows = new Map();
let liveKey = '';
const orDash = (v, f = Math.round) => (v === null ? '-' : String(f(v)));

function drawLive(cars) {
  $('liveBox').hidden = !cars.length;
  const key = cars.map((c) => c.i + c.name).join();
  if (key !== liveKey) {
    liveKey = key;
    liveRows.clear();
    const half = Math.ceil(cars.length / 2);
    const groups = cars.length > 8 && innerWidth > 1300 ? [cars.slice(0, half), cars.slice(half)] : [cars];
    $('live').replaceChildren(...groups.map((g) => {
      const table = el('table');
      const head = el('tr');
      for (const [h, c] of [['DRIVER', ''], ['KM/H', 'n'], ['GEAR', 'n'], ['THROTTLE', ''], ['BRAKE', ''], ['STEERING', 'n wide'], ['RPM', 'n wide']]) head.append(el('th', c, h));
      table.append(head, ...g.map(liveRow));
      const box = el('div');
      box.append(table);
      return box;
    }));
  }
  for (const c of cars) {
    const r = liveRows.get(c.i);
    setText(r.spd, orDash(c.spd));
    setText(r.gear, orDash(c.gear, (g) => (g < 0 ? 'R' : g === 0 ? 'N' : g)));
    setText(r.steer, orDash(c.steer, (s) => `${Math.round(s)}°`));
    setText(r.rpm, orDash(c.rpm));
    r.pit.hidden = !c.pit;
    for (const k of ['gas', 'brk']) {
      r[k].bar.hidden = c[k] === null;
      r[k].fill.style.width = `${c[k] ?? 0}%`;
      setText(r[k].none, c[k] === null ? '-' : '');
    }
    r.brk.bar.title = c.pedal ? 'Brake pedal' : 'Brake lights: AC servers do not send pedal pressure';
  }
}

function liveRow(c) {
  const tr = el('tr');
  const r = { pit: el('span', 'pit', 'PIT') };
  const name = el('td', '', `${carNo(c)} ${c.name}`.trim());
  name.append(r.pit);
  tr.append(name);
  const num = (k, cls = '') => { r[k] = el('td', `n ${cls}`); tr.append(r[k]); };
  const bar = (k) => {
    const td = el('td');
    r[k] = { bar: el('span', `bar ${k}`), fill: el('i'), none: el('span') };
    r[k].bar.append(r[k].fill);
    td.append(r[k].bar, r[k].none);
    tr.append(td);
  };
  num('spd'); num('gear'); bar('gas'); bar('brk'); num('steer', 'wide'); num('rpm', 'wide');
  liveRows.set(c.i, r);
  return tr;
}

// ------------------------------------------------------------------ sessions and laps

const getJson = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(r.statusText); return r.json(); };
const getSession = (id) => getJson(`/api/telemetry/session?id=${encodeURIComponent(id)}`);
let current = null;       // { info, laps }
let chosenByHand = false; // otherwise the newest session is followed
let selected = [];        // [{ entry, slot, cols, grid }]

let loading = false;
let again = false;
async function loadSessions() {
  if (loading) { again = true; return; }
  loading = true;
  try {
    const { sessions } = await getJson('/api/telemetry/sessions');
    const keep = chosenByHand && sessions.some((s) => s.id === current?.info.id);
    // Unless a session was picked by hand, show the one being recorded now, never an older one.
    const now = status?.on && sessions.find((s) => s.id === status.session);
    const want = keep ? current.info.id : now ? now.id : sessions[0]?.id;
    const next = want ? await getSession(want) : null;
    whenFree(() => {
      const sel = $('session');
      sel.hidden = !sessions.length;
      sel.replaceChildren(...sessions.map((s) => {
        const o = el('option', '', sessionName(s));
        o.value = s.id;
        return o;
      }));
      showSession(next);
    });
  } catch (err) {
    message(`Could not load laps: ${err.message}`);
  } finally {
    loading = false;
    if (again) { again = false; loadSessions(); }
  }
}

const sessionName = (s) => `${new Date(s.startedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · ${s.track || 'Track'} · ${s.kind} · ${s.drivers} drivers, ${s.laps} laps`;

$('session').onchange = async () => {
  chosenByHand = true;
  try { showSession(await getSession($('session').value)); } catch (err) { message(`Could not load laps: ${err.message}`); }
};

function showSession(next) {
  const other = next?.info.id !== current?.info.id;
  current = next;
  if (next) $('session').value = next.info.id;
  if (!other) { drawDrivers(); return; }
  selected = [];
  zoom = [0, 1];
  cursor = null;
  // start with something to look at: the two fastest drivers' best laps
  Promise.all(drivers().filter((d) => d.best).slice(0, 2).map((d) => select(d.best))).then(drawAll);
}

/** Fastest first; only valid laps without a pit stop count as a best. */
function drivers() {
  const by = new Map();
  for (const l of current?.laps || []) {
    const key = `${l.car}|${l.name}`;
    if (!by.has(key)) by.set(key, { name: l.name, number: l.number, laps: [], best: null });
    const d = by.get(key);
    d.laps.push(l);
    if (l.ok !== false && !l.pit && (!d.best || l.ms < d.best.ms)) d.best = l;
  }
  return [...by.values()].sort((a, b) => (a.best?.ms ?? Infinity) - (b.best?.ms ?? Infinity));
}

function message(text) {
  const tr = el('tr');
  tr.append(el('td', 'note', text));
  $('drivers').replaceChildren(tr);
}

function drawDrivers() {
  const rows = drivers().map((d) => {
    const tr = el('tr');
    const chips = el('div', 'chips');
    for (const l of d.laps) {
      const on = selected.find((s) => s.entry.id === l.id);
      const b = el('button', `chip${l.ok === false ? ' bad' : ''}${d.best === l ? ' best' : ''}${on ? ' sel' : ''}`);
      b.append(el('small', '', `L${l.lap}${l.pit ? ' pit' : ''}`), document.createTextNode(fmtLap(l.ms)));
      if (on) b.style.borderColor = COLORS[on.slot];
      b.setAttribute('aria-pressed', String(!!on));
      b.onclick = () => toggle(l);
      chips.append(b);
    }
    const td = el('td');
    td.append(chips);
    tr.append(el('td', '', `${carNo(d)} ${d.name}`.trim()), td);
    return tr;
  });
  if (rows.length) $('drivers').replaceChildren(...rows);
  else message(status?.on ? 'No complete laps in this session yet. Each lap shows up here when the driver crosses the line, if recording was on for the whole lap.' : 'Nothing recorded yet. Press RECORD ALL DRIVERS during a session.');
}

async function toggle(l) {
  const k = selected.findIndex((s) => s.entry.id === l.id);
  if (k >= 0) selected.splice(k, 1);
  else {
    if (selected.length === COLORS.length) selected.pop(); // the last one picked makes room
    await select(l);
  }
  drawAll();
}

async function select(l) {
  const { info } = current;
  const slot = COLORS.findIndex((_, s) => !selected.some((x) => x.slot === s));
  const item = { entry: l, slot };
  selected.push(item); // holds the colour while loading
  try {
    item.cols = await getJson(`/api/telemetry/lap?session=${encodeURIComponent(info.id)}&id=${encodeURIComponent(l.id)}`);
    item.grid = resample(item.cols, gridSize(info.lengthM), l.have);
  } catch {
    selected = selected.filter((s) => s !== item);
  }
}

// ------------------------------------------------------------------ charts

let zoom = [0, 1];   // part of the lap shown
let cursor = null;   // 0..1
let charts = [];
const PAD = { l: 48, r: 10 };
const laps = () => selected.filter((s) => s.grid);

function drawAll() {
  drawDrivers();
  $('compare').hidden = !laps().length;
  if (!laps().length) return;
  drawKeys();
  drawCharts();
  drawMap();
  moveCursor(cursor);
}

function drawKeys() {
  $('keys').replaceChildren(...laps().map((s) => {
    const e = s.entry;
    const row = el('div', 'lapkey');
    const line = el('i');
    line.style.background = COLORS[s.slot];
    const x = el('button', '', '✕');
    x.title = 'Remove this lap';
    x.setAttribute('aria-label', `Remove ${e.name}, lap ${e.lap}`);
    x.onclick = () => toggle(e);
    const notes = [e.ok === false && 'invalid', e.pit && 'pit lap', !e.timed && 'timed by eGT3', e.ms - e.traceMs > 1000 && 'time counts from the start lights'].filter(Boolean);
    row.append(line, el('b', '', `${carNo(e)} ${e.name}`.trim()), x, el('span', '', [`Lap ${e.lap}`, fmtLap(e.ms), ...notes].join(' · ')));
    return row;
  }));
}

/** The charts worth showing for these laps, each with one line per lap that has the channel. */
function panels() {
  const sel = laps();
  const out = [];
  if (sel.length > 1) {
    const sign = (v) => (v > 0 ? '+' : '');
    out.push({
      name: 'Time delta', note: `seconds behind (+) or ahead (-) of ${sel[0].entry.name}, lap ${sel[0].entry.lap}`, h: 96, zero: true,
      fmt: (v) => sign(v) + v.toFixed(3), tick: (v) => sign(v) + v, rows: sel.slice(1).map((s) => ({ s, v: delta(sel[0].grid, s.grid) })),
    });
  }
  for (const [k, h] of [['spd', 190], ['gas', 84], ['brk', 84], ['steer', 100], ['gear', 84], ['rpm', 84]]) {
    const c = CHANNELS[k];
    const rows = sel.filter((s) => s.grid[k]).map((s) => ({ s, v: s.grid[k] }));
    const without = sel.filter((s) => !s.grid[k]).map((s) => s.entry.name);
    const onoff = (s) => k === 'brk' && s.entry.have.brk === 'onoff';
    const lights = sel.filter(onoff).map((s) => s.entry.name);
    const onlyLights = lights.length > 0 && lights.length === rows.length;
    const notes = [];
    if (lights.length) notes.push(`${onlyLights ? 'on or off' : `on or off only for ${lights.join(', ')}`}: AC servers send brake lights, not pedal pressure`);
    if (without.length) notes.push(`AC sent no ${c.name.toLowerCase()} for ${without.join(', ')}`);
    out.push({
      name: c.name + (c.unit && !onlyLights ? `, ${c.unit}` : ''), note: notes.join('. '), h, rows, step: c.hold, whole: c.hold, holds: onoff, zero: k === 'steer',
      fixed: k === 'gas' || k === 'brk' ? [0, 100] : null, marks: onlyLights ? [0, 100] : null,
      fmt: (v, s) => (onoff(s) ? (v > 50 ? 'on' : 'off') : v.toFixed(c.d)),
      tick: (v) => (onlyLights ? (v ? 'on' : 'off') : k === 'rpm' ? v.toLocaleString('en') : String(v)),
    });
  }
  return out;
}

function drawCharts() {
  const w = Math.max(280, $('charts').clientWidth);
  const n = laps()[0].grid.t.length - 1;
  const g0 = Math.max(0, Math.floor(zoom[0] * n)), g1 = Math.min(n, Math.ceil(zoom[1] * n));
  const X = (g) => PAD.l + ((g / n - zoom[0]) / (zoom[1] - zoom[0])) * (w - PAD.l - PAD.r);
  const km = (current.info.lengthM || 0) / 1000;
  const all = panels();
  charts = all.map((c, idx) => {
    const last = idx === all.length - 1;
    const h = c.rows.length ? c.h : 8;
    const full = h + (last ? 20 : 0);
    const box = el('div', 'chart');
    const head = el('h3');
    const values = el('span', 'row');
    head.append(el('span', '', c.name), values, el('span', 'note', c.note));
    const s = svg('svg', { height: full, viewBox: `0 0 ${w} ${full}`, 'aria-hidden': 'true' });
    const clip = svg('clipPath', { id: `clip${idx}` });
    clip.append(svg('rect', { x: PAD.l, y: 0, width: w - PAD.l - PAD.r, height: h }));
    s.append(clip);
    box.append(head, s);

    let lo = Infinity, hi = -Infinity;
    for (const r of c.rows) for (let g = g0; g <= g1; g++) if (r.v[g] !== null) { lo = Math.min(lo, r.v[g]); hi = Math.max(hi, r.v[g]); }
    if (c.fixed) [lo, hi] = c.fixed;
    if (c.zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (!(hi > lo)) { hi = (Number.isFinite(hi) ? hi : 0) + 0.5; lo = hi - 1; }
    const Y = (v) => 5 + (1 - (v - lo) / (hi - lo)) * (h - 10);

    if (c.rows.length) {
      let marks = c.marks || (c.fixed ? [0, 50, 100] : ticks(lo, hi, c.h > 150 ? 5 : c.zero ? 4 : 3));
      if (c.whole) marks = marks.filter(Number.isInteger);
      for (const v of marks) {
        s.append(svg('line', { class: c.zero && v === 0 ? 'zero' : 'grid', x1: PAD.l, x2: w - PAD.r, y1: Y(v), y2: Y(v) }));
        s.append(svg('text', { x: PAD.l - 6, y: Math.min(h - 1, Math.max(10, Y(v) + 4)), 'text-anchor': 'end' }, c.tick(v)));
      }
    }
    if (last) {
      const whole = km || 100;
      for (const v of ticks(zoom[0] * whole, zoom[1] * whole, w > 700 ? 8 : 4)) {
        const x = X((v / whole) * n);
        s.append(svg('text', { x, y: h + 15, 'text-anchor': x > w - 40 ? 'end' : 'middle' }, km ? `${v} km` : `${v}%`));
      }
    }
    const lines = svg('g', { 'clip-path': `url(#clip${idx})` });
    for (const r of c.rows) {
      let d = '';
      let prev = null;
      for (let g = g0; g <= g1; g++) {
        const v = r.v[g];
        if (v === null) { prev = null; continue; }
        const x = X(g).toFixed(1), y = Y(v).toFixed(1);
        d += prev === null ? `M${x} ${y}` : (c.step || c.holds?.(r.s)) && prev !== y ? `H${x}V${y}` : `L${x} ${y}`;
        prev = y;
      }
      const path = svg('path', { class: 'trace', d });
      path.style.stroke = COLORS[r.s.slot];
      lines.append(path);
    }
    const line = svg('line', { class: 'cur', y1: 0, y2: h, visibility: 'hidden' });
    const pick = svg('rect', { class: 'pick', y: 0, height: h, width: 0 });
    s.append(lines, pick, line);

    const cells = c.rows.map((r) => {
      const v = el('span', 'v');
      const key = el('i');
      key.style.background = COLORS[r.s.slot];
      const text = el('b');
      v.append(key, text);
      values.append(v);
      return { r, v, text };
    });
    return { fmt: c.fmt, box, line, pick, cells };
  });
  $('charts').replaceChildren(...charts.map((c) => c.box));
  $('unzoom').hidden = zoom[0] === 0 && zoom[1] === 1;
}

const toPart = (clientX) => {
  const r = $('charts').getBoundingClientRect();
  const f = (clientX - r.left - PAD.l) / (r.width - PAD.l - PAD.r);
  return zoom[0] + Math.min(1, Math.max(0, f)) * (zoom[1] - zoom[0]);
};
const toX = (part) => PAD.l + ((part - zoom[0]) / (zoom[1] - zoom[0])) * ($('charts').clientWidth - PAD.l - PAD.r);

function moveCursor(part) {
  cursor = part;
  if (!laps().length) return;
  const n = laps()[0].grid.t.length - 1;
  const g = part === null ? null : Math.round(part * n);
  for (const c of charts) {
    c.line.setAttribute('visibility', g === null ? 'hidden' : 'visible');
    if (g !== null) for (const a of ['x1', 'x2']) c.line.setAttribute(a, toX(g / n));
    for (const { r, v, text } of c.cells) {
      const there = g !== null && r.v[g] !== null;
      v.style.visibility = there ? 'visible' : 'hidden';
      if (there) setText(text, c.fmt(r.v[g], r.s));
    }
  }
  if (mapDot) {
    const { x, z } = mapDot.grid;
    const there = g !== null && x[g] !== null && z[g] !== null;
    mapDot.dot.setAttribute('visibility', there ? 'visible' : 'hidden');
    if (there) { mapDot.dot.setAttribute('cx', x[g]); mapDot.dot.setAttribute('cy', z[g]); }
  }
  const at = part === null ? '' : current.info.lengthM ? `${((part * current.info.lengthM) / 1000).toFixed(2)} km` : `${(part * 100).toFixed(1)}% of the lap`;
  setText($('hint'), part === null ? 'Move over a chart to read values. Drag to zoom in.' : `At ${at}. Drag to zoom in.`);
}

let dragFrom = null;
const box = $('charts');
box.addEventListener('pointerdown', (e) => {
  if (e.button === 0 && e.pointerType === 'mouse') { dragFrom = toPart(e.clientX); box.setPointerCapture(e.pointerId); }
  moveCursor(toPart(e.clientX));
});
box.addEventListener('pointermove', (e) => {
  const at = toPart(e.clientX);
  if (dragFrom !== null) {
    for (const c of charts) {
      c.pick.setAttribute('x', Math.min(toX(dragFrom), toX(at)));
      c.pick.setAttribute('width', Math.abs(toX(at) - toX(dragFrom)));
    }
  }
  moveCursor(at);
});
box.addEventListener('pointerup', (e) => {
  if (dragFrom === null) return;
  const at = toPart(e.clientX);
  const [a, b] = [Math.min(dragFrom, at), Math.max(dragFrom, at)];
  dragFrom = null;
  if (toX(b) - toX(a) > 8 && b - a > 0.005) zoom = [a, b]; // a click isn't a zoom
  drawCharts();
  moveCursor(at);
});
box.addEventListener('pointercancel', () => { dragFrom = null; drawCharts(); moveCursor(cursor); });
box.addEventListener('pointerleave', () => { if (dragFrom === null) moveCursor(null); });
box.addEventListener('keydown', (e) => {
  const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!by) return;
  e.preventDefault();
  const step = ((zoom[1] - zoom[0]) / 200) * (e.shiftKey ? 10 : 1);
  moveCursor(Math.min(zoom[1], Math.max(zoom[0], (cursor ?? zoom[0]) + by * step)));
});
$('unzoom').onclick = () => { zoom = [0, 1]; drawCharts(); moveCursor(null); };

// ------------------------------------------------------------------ where on track

let mapDot = null; // the cursor is the same place on track for every lap, so one dot
function drawMap() {
  const m = $('map');
  const grid = laps().find((s) => s.grid.x && s.grid.z)?.grid;
  m.parentElement.hidden = !grid;
  mapDot = null;
  if (!grid) return;
  const pts = grid.x.map((x, k) => [x, grid.z[k]]).filter(([x, z]) => x !== null && z !== null);
  const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  const pad = Math.max(x1 - x0, z1 - z0) * 0.04;
  const [vw, vh] = [x1 - x0 + 2 * pad, z1 - z0 + 2 * pad];
  const px = Math.max(vw / 306, vh / 300); // metres per pixel
  m.setAttribute('viewBox', `${x0 - pad} ${z0 - pad} ${vw} ${vh}`);
  m.style.height = `${Math.round(vh / px)}px`;
  m.replaceChildren(svg('path', { d: `M${pts.map(([x, z]) => `${x.toFixed(1)} ${z.toFixed(1)}`).join('L')}Z`, fill: 'none', stroke: '#5b6573', 'stroke-width': 4 * px, 'stroke-linejoin': 'round' }));
  const dot = svg('circle', { r: 7 * px, fill: '#eef1f5', stroke: '#14171c', 'stroke-width': 2 * px, visibility: 'hidden' });
  m.append(dot);
  mapDot = { grid, dot };
}

// ------------------------------------------------------------------ CSV

$('csv').onclick = () => {
  const blob = new Blob(['﻿', toCsv(laps(), current.info.lengthM)], { type: 'text/csv' });
  const a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${current.info.id}_${laps().map((s) => s.entry.id).join('_')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};

let width = innerWidth;
addEventListener('resize', () => {
  if (innerWidth === width) return;
  width = innerWidth;
  liveKey = '';
  if (laps().length) { drawCharts(); moveCursor(cursor); }
});
