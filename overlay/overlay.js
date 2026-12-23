import { connectFeed, fmtLap, fmtSector, fmtGap, fmtClock, splitName, carHue, carNo, classColour, el, setText } from './feed.js';

// ------------------------------------------------------------------ setup

const params = new URLSearchParams(location.search);
const only = params.get('only') ? params.get('only').split(',') : null; // e.g. ?only=tower,map
if (params.get('bg')) document.body.classList.add('testbg');

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const ROW = 32;
const STALE_MS = 4000;

function fit() {
  const s = Math.min(innerWidth / 1920, innerHeight / 1080);
  stage.style.transform = `scale(${s})`;
}
addEventListener('resize', fit);
fit();

let ui = { tower: true, map: true, driverCard: true, battles: true, toasts: true, results: false, towerMode: 'auto', towerSize: 100, towerClass: 'all', pinnedCar: null };
let state = null;
let track = null;
let stateAt = 0;
let lastFlag = null;

connectFeed(onMessage, (up) => { if (!up) stage.classList.add('stale'); });

function onMessage(m) {
  if (m.type === 'hello' || m.type === 'ui') { ui = { ...ui, ...m.ui }; render(); }
  if (m.sponsors) { sp = m.sponsors; renderSponsors(); }
  if (m.type === 'track') { track = m; buildMap(); }
  else if (m.type === 'state') { state = m; stateAt = performance.now(); render(); }
  else if (m.type === 'event') onEvent(m);
}

const allowed = (name) => !only || only.includes(name);
function show(node, on) { node.classList.toggle('hidden', !on); }

// ------------------------------------------------------------------ render

function applyTowerSize() {
  const pct = Math.min(160, Math.max(80, Number(ui.towerSize) || 100));
  stage.style.setProperty('--tower-scale', String(pct / 100));
  // driver card: tower width + 40 gap + 820 wide; battle ribbon: 520 wide, 40 from the right edge
  stage.classList.toggle('stack-battle', 440 * pct / 100 + 40 + 820 > 1920 - 40 - 520 - 20);
}

function render() {
  applyTowerSize();
  show($('header'), allowed('header') && !!state);
  // the results board takes the whole screen, so the tower and map step aside while it is up
  show($('tower'), allowed('tower') && ui.tower && !ui.results && !!state);
  // while AC plays a replay the standings are the last live ones, and where the cars were then means nothing
  show($('map'), allowed('map') && ui.map && !ui.results && !!track?.points?.length && !state?.held);
  show($('toasts'), allowed('toasts') && ui.toasts);
  show($('results'), allowed('results') && ui.results && !!state);
  if (!state) return;
  renderHeader();
  if (ui.tower) renderTower();
  renderCard();
  renderBattle();
  renderCountdown();
  if (ui.results) renderResults();
  renderFlagbar();
}

const row = (i) => state.rows.find((r) => r.i === i);
const isRace = () => state.session.kind === 3;

// Several classes in one race (Le Mans Ultimate): positions and gaps mean the class, unless the whole field is shown.
const multi = () => state.classes.length > 0;
const shownClass = () => (multi() && state.classes.includes(ui.towerClass) ? ui.towerClass : null);
const inClass = (cls) => state.rows.filter((r) => r.cls === cls);
const posOf = (r) => (multi() ? r.cplace : r.place);
const clsText = (cls) => (cls ? `${cls} ` : '');

/** A field too long for the screen: the first `keep` rows stay, the rest takes turns. */
function page(rows, max, keep, every = 10000) {
  if (rows.length <= max) return rows;
  const size = max - keep, rest = rows.length - keep, pages = Math.ceil(rest / size);
  const k = Math.floor(Date.now() / every) % pages;
  const from = keep + Math.min(k * size, rest - size); // the last page is full too
  return [...rows.slice(0, keep), ...rows.slice(from, from + size)];
}
const dotted = (...parts) => parts.filter(Boolean).join(' · ');

// ------------------------------------------------------------------ sponsors
// eGT3 stays the main brand: sponsors only ever fill these secondary slots.

let sp = { sponsors: [], rotateSeconds: 12, showTitle: true, showPartners: true, showSegments: true };
let partnerIdx = 0;
let partnerTimer = null;

const logoUrl = (s) => `/sponsor-logos/${s.logo}`;
const activeSponsors = () => sp.sponsors.filter((s) => s.enabled);
const titleSponsor = () => (sp.showTitle ? activeSponsors().find((s) => s.tier === 'title') : null);
const partners = () => (sp.showPartners ? activeSponsors().filter((s) => s.tier === 'partner') : []);
const segmentSponsor = (seg) => (sp.showSegments ? activeSponsors().find((s) => s.segments.includes(seg)) : null);
const tileHtml = (s, cls = '') => `<div class="logo-tile ${s.tile} ${cls}"><img src="${logoUrl(s)}" alt=""></div>`;
const presentedBy = (seg) => {
  const s = segmentSponsor(seg);
  return s ? `<div class="presented-by"><span>PRESENTED BY</span>${tileHtml(s)}</div>` : '';
};

function setTile(tile, s) {
  tile.className = `logo-tile ${s.tile}`;
  const img = tile.querySelector('img');
  if (img.getAttribute('src') !== logoUrl(s)) img.src = logoUrl(s);
}

function showPartner(animate) {
  const list = partners();
  const slot = $('partnerSlot');
  show(slot, list.length > 0);
  if (!list.length) return;
  const s = list[partnerIdx % list.length];
  const tile = slot.querySelector('.logo-tile');
  const img = tile.querySelector('img');
  if (!animate) { setTile(tile, s); return; }
  img.classList.add('swap');
  setTimeout(() => { setTile(tile, s); img.classList.remove('swap'); }, 320);
}

function renderSponsors() {
  const t = titleSponsor();
  show($('titleSponsor'), !!t);
  if (t) setTile($('titleSponsor').querySelector('.logo-tile'), t);
  clearInterval(partnerTimer);
  partnerIdx = 0;
  showPartner(false);
  if (partners().length > 1) partnerTimer = setInterval(() => { partnerIdx++; showPartner(true); }, sp.rotateSeconds * 1000);
  battleSponsorKey = null; // refresh the battle ribbon's sponsor on the next frame
  resultsSponsorKey = null;
}

function showSponsorBreak() {
  const node = $('sponsorBreak');
  const t = titleSponsor();
  const list = activeSponsors().filter((s) => s !== t);
  if (!t && !list.length) return;
  node.innerHTML = `
    <div class="top"><img src="assets/egt3-mark.png" alt="eGT3"><h1>eGT3<small>INDIAN NATIONAL RACING CHAMPIONSHIP</small></h1></div>
    ${t ? `<div class="label">PRESENTED BY</div>${tileHtml(t, 'title-tile')}` : ''}
    ${list.length ? `<div class="label">OUR PARTNERS</div><div class="grid">${list.map((s) => tileHtml(s)).join('')}</div>` : ''}`;
  show(node, allowed('sponsors'));
  clearTimeout(showSponsorBreak.timer);
  showSponsorBreak.timer = setTimeout(() => show(node, false), 12000);
}

// ------------------------------------------------------------------ header

function renderHeader() {
  const s = state.session;
  setText($('sessKind'), state.held ? 'REPLAY' : s.label);
  setText($('trackName'), track?.name || state.track?.name || '');
  $('air').innerHTML = `AIR <b>${Math.round(state.weather.air)}°</b>`;
  $('road').innerHTML = `TRACK <b>${Math.round(state.weather.road)}°</b>`;
}

function headerProgress() {
  const s = state.session;
  const elapsed = performance.now() - stateAt;
  if (s.finished || (isRace() && state.rows[0]?.fin)) return 'CHEQUERED';
  if (isRace() && !s.timed && s.laps > 0) return `LAP ${Math.max(1, s.currentLap || 1)} / ${s.laps}`;
  return fmtClock(Math.max(0, s.timeLeft - elapsed));
}

// ------------------------------------------------------------------ tower

const rowEls = new Map();
const MODE_LABEL = { interval: 'INTERVAL', gap: 'GAP TO LEADER', best: 'BEST LAP', last: 'LAST LAP', pits: 'PIT STOPS' };

function towerMode() {
  if (ui.towerMode && ui.towerMode !== 'auto') return ui.towerMode;
  return isRace() ? 'interval' : 'gap';
}

function makeRow() {
  const root = el('div', 'trow');
  const parts = {
    pos: el('div', 'pos'), stripe: el('div', 'stripe'), cls: el('div', 'cls'), num: el('div', 'num'),
    name: el('div', 'name'), chips: el('div', 'chips'), val: el('div', 'val'),
  };
  root.append(parts.pos, parts.stripe, parts.cls, parts.num, parts.name, parts.chips, parts.val);
  return { root, ...parts, chipKey: '', nameKey: '' };
}

function towerValue(r, mode) {
  const own = !!shownClass();
  const k = (own ? r.cplace : r.place) - 1;
  const gap = own ? r.cgap : r.gap, int = own ? r.cint : r.int;
  const race = isRace();
  if (mode === 'best') return { text: fmtLap(r.best), cls: r.fastest ? 'purple' : '' };
  if (mode === 'last') return { text: fmtLap(r.last), cls: r.last > 0 && !r.lastOk ? 'bad' : '' };
  if (mode === 'pits') return { text: r.pit ? (r.box ? 'IN BOX' : 'PIT LANE') : `${r.pitCount} STOP${r.pitCount === 1 ? '' : 'S'}`, cls: '' };
  if (k === 0) return race ? { text: 'LEADER', cls: 'lead' } : { text: fmtLap(r.best), cls: r.fastest ? 'purple' : '' };
  if (!race && !(r.best > 0)) return { text: 'NO TIME', cls: 'lead' };
  const g = mode === 'gap' ? gap : (int || gap);
  return { text: fmtGap(g), cls: '' };
}

function renderTower() {
  const mode = towerMode();
  const cls = shownClass();
  setText($('towerMode'), clsText(cls) + (!isRace() && mode === 'gap' ? 'GAP TO P1' : MODE_LABEL[mode]));
  renderLegend(cls);
  // what fits between the header and the bottom of the picture
  const scale = Math.min(160, Math.max(80, Number(ui.towerSize) || 100)) / 100;
  const other = 76 + 26 + (multi() ? 24 : 0) + ($('partnerSlot').classList.contains('hidden') ? 0 : 48);
  const rows = page(cls ? inClass(cls) : state.rows, Math.floor((1080 / scale - other - 14) / ROW), 5);
  const battleCars = new Set(state.battles.flatMap((b) => [b.a, b.b]));
  const box = $('towerRows');
  const seen = new Set();
  rows.forEach((r, k) => {
    let e = rowEls.get(r.i);
    if (!e) {
      e = makeRow();
      e.root.style.transform = `translateY(${k * ROW}px)`;
      rowEls.set(r.i, e);
      box.append(e.root);
    }
    seen.add(r.i);
    e.root.style.transform = `translateY(${k * ROW}px)`;
    e.root.classList.toggle('p1', (cls ? r.cplace : r.place) === 1);
    e.root.classList.toggle('focus', r.i === (ui.pinnedCar ?? state.focus));
    e.root.classList.toggle('out', r.out || r.ret);
    e.root.classList.toggle('battle', isRace() && battleCars.has(r.i));
    setText(e.pos, String(cls ? r.cplace : r.place));
    e.stripe.style.background = cls ? classColour(cls) : `hsl(${carHue(r)} 85% 55%)`;
    // whole field: the class, by its colour, with the position in it
    const badge = multi() && !cls;
    e.root.classList.toggle('mixed', badge);
    if (badge) { setText(e.cls, String(r.cplace)); e.cls.style.background = classColour(r.cls); }
    setText(e.num, String(r.number));
    e.num.classList.toggle('none', !r.number);
    setName(e, r.name);
    const v = towerValue(r, mode);
    setText(e.val, v.text);
    e.val.className = `val ${v.cls}`;

    const chips = [];
    if (r.pit) chips.push(r.box ? ['box', 'BOX'] : ['pit', 'PIT']);
    if (r.fastest && mode !== 'best') chips.push(['fl', 'FL']);
    if (r.fin) chips.push(['fin', '']);
    if (r.out) chips.push(['out', 'OUT']);
    const key = chips.map((c) => c.join(':')).join('|');
    if (key !== e.chipKey) {
      e.chipKey = key;
      e.chips.replaceChildren(...chips.map(([cls, text]) => el('span', `chip ${cls}`, text)));
    }
  });
  for (const [i, e] of rowEls) if (!seen.has(i)) { e.root.remove(); rowEls.delete(i); }
  box.style.height = `${rows.length * ROW}px`;
  for (const e of rowEls.values()) fitName(e);
}

let legendKey = '';
function renderLegend(cls) {
  const key = state.classes.join('|') + cls;
  if (key === legendKey) return;
  legendKey = key;
  const node = $('classLegend');
  show(node, multi() && !cls);
  node.replaceChildren(...state.classes.map((c) => { const s = el('span', '', c); s.style.setProperty('--cls', classColour(c)); return s; }));
}

// Full name: first names regular, surname bold. Rebuilt only when the name changes.
function setName(e, name) {
  if (e.fullName === name) return;
  e.fullName = name;
  const n = splitName(name);
  e.name.replaceChildren(...(n.first ? [el('span', 'first', n.first)] : []), el('span', 'last', n.last));
  e.nameKey = '';
}

// A long name shrinks until it fits rather than being cut off. Re-measured only when the name or the chips
// next to it change (chips take room), and skipped while the tower is hidden (nothing to measure).
function fitName(e) {
  const key = `${e.fullName}|${e.chipKey}`;
  if (e.nameKey === key) return;
  e.name.style.fontSize = '';
  const room = e.name.clientWidth;
  if (!room) return;
  // first guess from the ratio, then step down: spacing doesn't scale exactly with the font
  let size = 18 * room / e.name.scrollWidth;
  while (e.name.scrollWidth > room && size > 11) {
    e.name.style.fontSize = `${Math.floor(size * 2) / 2}px`;
    size -= 0.5;
  }
  e.nameKey = key;
}

// ------------------------------------------------------------------ track map

let mapProj = null;
const dots = new Map();

function buildMap() {
  const svg = $('mapSvg');
  svg.replaceChildren();
  dots.clear();
  mapProj = null;
  if (!track?.points?.length) return;
  const W = 400, H = 300, PAD = 22;
  let pts = track.points.map(([x, z]) => [x, z]);
  let minX = Math.min(...pts.map((p) => p[0])), maxX = Math.max(...pts.map((p) => p[0]));
  let minZ = Math.min(...pts.map((p) => p[1])), maxZ = Math.max(...pts.map((p) => p[1]));
  const rotate = (maxZ - minZ) > (maxX - minX) * 1.15; // tall tracks are turned to fit the wide box
  const raw = (x, z) => (rotate ? [z, -x] : [x, z]);
  pts = pts.map(([x, z]) => raw(x, z));
  minX = Math.min(...pts.map((p) => p[0])); maxX = Math.max(...pts.map((p) => p[0]));
  minZ = Math.min(...pts.map((p) => p[1])); maxZ = Math.max(...pts.map((p) => p[1]));
  const s = Math.min((W - PAD * 2) / (maxX - minX || 1), (H - PAD * 2) / (maxZ - minZ || 1));
  const ox = (W - (maxX - minX) * s) / 2, oz = (H - (maxZ - minZ) * s) / 2;
  mapProj = (x, z) => { const [a, b] = raw(x, z); return [ox + (a - minX) * s, oz + (b - minZ) * s]; };

  const d = track.points.map(([x, z], k) => `${k ? 'L' : 'M'}${mapProj(x, z).map((v) => v.toFixed(1)).join(',')}`).join('') + 'Z';
  const ns = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
  svg.append(mk('path', { d, class: 'track-under' }), mk('path', { d, class: 'track' }));

  // start/finish and sector lines, drawn across the track direction
  const tick = (frac, cls, len) => {
    const n = track.points.length;
    const k = Math.floor(frac * n) % n;
    const [x1, y1] = mapProj(...track.points[k]);
    const [x2, y2] = mapProj(...track.points[(k + 1) % n]);
    const dx = x2 - x1, dy = y2 - y1, l = Math.hypot(dx, dy) || 1;
    const nx = (-dy / l) * len, ny = (dx / l) * len;
    svg.append(mk('line', { x1: x1 - nx, y1: y1 - ny, x2: x1 + nx, y2: y1 + ny, class: cls }));
  };
  (track.splits || []).forEach((f, k) => { if (k > 0 && f > 0) tick(f, 'sector-tick', 7); });
  tick(0, 'sf', 9);

  const layer = mk('g', { id: 'dots' });
  svg.append(layer);
}

function syncDots() {
  if (!mapProj || !state) return;
  const layer = document.getElementById('dots');
  if (!layer) return;
  const ns = 'http://www.w3.org/2000/svg';
  const focus = ui.pinnedCar ?? state.focus;
  const seen = new Set();
  for (const r of state.rows) {
    if (r.out) continue;
    seen.add(r.i);
    let d = dots.get(r.i);
    const [tx, ty] = mapProj(r.x, r.z);
    if (!d) {
      const g = document.createElementNS(ns, 'g');
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('r', '8');
      const t = document.createElementNS(ns, 'text');
      g.append(c, t);
      layer.append(g);
      d = { g, t, x: tx, y: ty };
      dots.set(r.i, d);
    }
    d.tx = tx; d.ty = ty;
    d.t.textContent = posOf(r);
    d.g.firstChild.style.fill = multi() && r.i !== focus ? classColour(r.cls) : '';
    d.g.setAttribute('class', `dot${posOf(r) === 1 ? (multi() ? ' first' : ' lead') : ''}${r.i === focus ? ' focus' : ''}${r.pit ? ' pit' : ''}`);
  }
  for (const [i, d] of dots) if (!seen.has(i)) { d.g.remove(); dots.delete(i); }
  // paint order: back markers first, leader and focused car on top
  [...state.rows].reverse().forEach((r) => { const d = dots.get(r.i); if (d) layer.append(d.g); });
  const f = dots.get(focus);
  if (f) layer.append(f.g);
}

function animateDots(dt) {
  const k = Math.min(1, dt * 9);
  for (const d of dots.values()) {
    if (d.tx === undefined) continue;
    // a jump of more than a third of the map (pit teleport, session reset) snaps instead of sliding
    if (Math.hypot(d.tx - d.x, d.ty - d.y) > 130) { d.x = d.tx; d.y = d.ty; }
    d.x += (d.tx - d.x) * k;
    d.y += (d.ty - d.y) * k;
    d.g.setAttribute('transform', `translate(${d.x.toFixed(1)},${d.y.toFixed(1)})`);
  }
}

// ------------------------------------------------------------------ driver card

const card = (() => {
  const root = $('card');
  root.innerHTML = `
    <div class="posbox"><b data-k="pos">-</b><small data-k="delta"></small></div>
    <div class="who">
      <div class="first" data-k="first"></div>
      <div class="last" data-k="last"></div>
      <div class="tags" data-k="tags"></div>
    </div>
    <div class="timing">
      <div class="laptime"><span data-k="lapLabel">LAP</span><b data-k="lapTime">-</b></div>
      <div class="sectors" data-k="sectors"></div>
      <div class="refs"><span>BEST <b data-k="best">-</b></span><span>LAST <b data-k="last2">-</b></span></div>
    </div>
    <div class="gaps"><span data-k="ahead"></span><span data-k="behind"></span></div>`;
  const ref = {};
  root.querySelectorAll('[data-k]').forEach((n) => (ref[n.dataset.k] = n));
  return { root, ref, car: null, tagsKey: '' };
})();

function renderCard() {
  const target = ui.pinnedCar ?? state.focus;
  const r = target >= 0 ? row(target) : null;
  const on = allowed('card') && ui.driverCard && !!r && !ui.results && !state.held;
  card.root.classList.toggle('off', !on);
  card.car = r;
  if (!r) return;
  const { ref } = card;
  const rivals = multi() ? inClass(r.cls) : state.rows;
  const k = rivals.indexOf(r);
  setText(ref.pos, `P${posOf(r)}`);
  if (multi()) {
    setText(ref.delta, `P${r.place} OVERALL`);
    ref.delta.className = '';
  } else if (isRace() && r.gained) {
    setText(ref.delta, `${r.gained > 0 ? '▲' : '▼'} ${Math.abs(r.gained)} FROM P${r.grid}`);
    ref.delta.className = r.gained > 0 ? 'up' : 'down';
  } else {
    setText(ref.delta, isRace() ? (r.grid ? `STARTED P${r.grid}` : '') : state.session.label);
    ref.delta.className = '';
  }
  const n = splitName(r.name);
  setText(ref.first, n.first);
  setText(ref.last, n.last);
  const tyre = (r.tyre.match(/\(([^)]+)\)/) || [])[1] || '';
  const tags = [['cls', multi() && r.cls], ['no', carNo(r)], ['', r.nation], ['', r.car], ['', r.team], ['', tyre && `TYRE ${tyre}`], ['', r.pitCount ? `${r.pitCount} STOP${r.pitCount > 1 ? 'S' : ''}` : '']].filter((t) => t[1]);
  const key = tags.map((t) => t[1]).join('|');
  if (key !== card.tagsKey) {
    card.tagsKey = key;
    ref.tags.replaceChildren(...tags.map(([cls, text]) => el('span', cls, text)));
    const badge = ref.tags.querySelector('.cls');
    if (badge) badge.style.background = classColour(r.cls);
  }
  if (ref.sectors.children.length !== r.sectors.length) ref.sectors.replaceChildren(...r.sectors.map(() => el('div')));
  r.sectors.forEach((s, j) => {
    const d = ref.sectors.children[j];
    d.className = s.c || (s.live ? 'live' : '');
    setText(d, s.c ? fmtSector(s.ms) : `S${j + 1}`);
  });
  setText(ref.best, fmtLap(r.best));
  ref.best.className = r.fastest ? 'purple' : '';
  setText(ref.last2, fmtLap(r.last));

  const ahead = rivals[k - 1];
  const behind = rivals[k + 1];
  const int = (x) => (multi() ? x.cint : x.int);
  ref.ahead.innerHTML = ahead ? `AHEAD <b>${splitName(ahead.name).last}</b> ${fmtGap(int(r), false)}` : (isRace() ? `${multi() ? r.cls : 'RACE'} <b>LEADER</b>` : 'PROVISIONAL <b>P1</b>');
  ref.behind.innerHTML = behind ? `BEHIND <b>${splitName(behind.name).last}</b> ${fmtGap(int(behind), false)}` : '';
}

// AC's lap clock keeps running for a car that sits in the garage or never took the start: show no time instead of 20:51.5
const lapClockOk = (r) => r.lapMs > 0 && r.lapMs < (r.best > 0 ? r.best * 3 : 15 * 60000);

function tickCard() {
  const r = card.car;
  if (!r || !state) return;
  const { ref } = card;
  if (r.pit) {
    setText(ref.lapLabel, r.box ? 'IN BOX' : 'PIT LANE');
    setText(ref.lapTime, r.pitMs != null ? ((r.pitMs + performance.now() - stateAt) / 1000).toFixed(1) : '-');
  } else if (r.fin) {
    setText(ref.lapLabel, 'FINISHED');
    setText(ref.lapTime, fmtLap(r.last));
  } else {
    setText(ref.lapLabel, `LAP ${r.lap + 1}`);
    setText(ref.lapTime, state.session.started && lapClockOk(r) ? fmtLap(r.lapMs + performance.now() - stateAt).slice(0, -2) : '-:--.-');
  }
}

// ------------------------------------------------------------------ battle ribbon

function renderBattle() {
  const node = $('battle');
  const focus = ui.pinnedCar ?? state.focus;
  const list = state.battles;
  const b = isRace() && ui.battles && list.length ? (list.find((x) => x.a === focus || x.b === focus) || list[0]) : null;
  const on = allowed('battle') && !!b && !ui.results && !state.held;
  node.classList.toggle('off', !on);
  if (!b) return;
  const a = row(b.a), c = row(b.b);
  if (!a || !c) return;
  // label and pair change every frame; the sponsor tile is only rebuilt when the sponsor changes (no image flicker)
  if (!node.firstElementChild) node.innerHTML = '<div class="label"></div><div class="pair"></div><div class="spon"></div>';
  const [label, pair, spon] = node.children;
  label.innerHTML = `BATTLE FOR${b.cls ? ` ${b.cls}` : ''}<b>P${b.pos}</b>`;
  pair.innerHTML = `
      <div class="drv"><small>${dotted(`P${posOf(a)}`, carNo(a))}</small>${splitName(a.name).last}</div>
      <div class="gap">${b.gap.toFixed(3)}</div>
      <div class="drv" style="text-align:right"><small>${dotted(`P${posOf(c)}`, carNo(c))}</small>${splitName(c.name).last}</div>`;
  const key = segmentSponsor('battle')?.logo || '';
  if (key !== battleSponsorKey) {
    battleSponsorKey = key;
    spon.innerHTML = presentedBy('battle');
    spon.style.display = key ? 'flex' : 'none';
  }
}
let battleSponsorKey = null;

// ------------------------------------------------------------------ countdown

function renderCountdown() {
  const node = $('countdown');
  const s = state.session;
  const on = allowed('countdown') && isRace() && !s.started && s.toStart > 0 && !state.held;
  show(node, on);
  if (on) node.innerHTML = `<div class="label">RACE START</div><div class="value">${fmtClock(s.toStart)}</div>`;
}

// ------------------------------------------------------------------ flag bar

const GREEN_MS = 8000;
let barFlag = null;
let barSince = -Infinity;

function renderFlagbar() {
  const f = state.held ? 0 : state.session.flag;
  if (f !== barFlag) { barSince = barFlag === null ? -Infinity : performance.now(); barFlag = f; }
  // AC leaves the start flag up for the whole race: green is only news for a few seconds
  const cls = f === 1 && performance.now() - barSince > GREEN_MS ? '' : { 1: 'green', 2: 'yellow', 13: 'chequered', 14: 'white', 100: 'red' }[f] || '';
  const node = $('flagbar');
  node.className = cls ? `on ${cls}` : '';
}

// ------------------------------------------------------------------ results board

function renderResults() {
  const node = $('results');
  const race = isRace();
  const s = state.session;
  const head = race
    ? '<th>POS</th><th>DRIVER</th><th class="r">LAPS</th><th class="r">GAP</th><th class="r">BEST</th><th class="r">+/-</th>'
    : '<th>POS</th><th>DRIVER</th><th class="r">BEST LAP</th><th class="r">GAP</th><th class="r">LAPS</th>';
  // one class at a time, and no more than fits: with several classes or a very long field they take turns
  const picked = shownClass();
  const boards = (picked ? [picked] : multi() ? state.classes : [null]).flatMap((cls) => {
    const list = cls ? inClass(cls) : state.rows;
    return Array.from({ length: Math.ceil(list.length / 44) || 1 }, (_, p) => ({ cls, rows: list.slice(p * 44, p * 44 + 44) }));
  });
  const { cls, rows: shown } = boards[Math.floor(Date.now() / 12000) % boards.length];
  const line = (r) => {
    const place = cls ? r.cplace : r.place, toFirst = cls ? r.cgap : r.gap, k = place - 1;
    const n = splitName(r.name);
    const drv = `<td class="drv"><small>${carNo(r)}</small>${n.first ? n.first + ' ' : ''}<b>${n.last}</b></td>`;
    if (race) {
      const gap = k === 0 ? (r.fin ? 'WINNER' : 'LEADER') : fmtGap(toFirst);
      const pm = r.gained ? `<td class="r ${r.gained > 0 ? 'up' : 'down'}">${r.gained > 0 ? '▲' : '▼'}${Math.abs(r.gained)}</td>` : '<td class="r">-</td>';
      return `<tr><td class="pos">${place}</td>${drv}<td class="r">${r.lap}</td><td class="r">${gap}</td><td class="r ${r.fastest ? 'purple' : ''}">${fmtLap(r.best)}</td>${pm}</tr>`;
    }
    return `<tr><td class="pos">${place}</td>${drv}<td class="r ${r.fastest ? 'purple' : ''}">${fmtLap(r.best)}</td><td class="r">${k === 0 ? '' : fmtGap(toFirst)}</td><td class="r">${r.lap}</td></tr>`;
  };
  const rows = shown.map(line);
  const half = rows.length > 14 ? Math.ceil(rows.length / 2) : rows.length;
  const table = (part) => `<table><thead><tr>${head}</tr></thead><tbody>${part.join('')}</tbody></table>`;
  const body = half < rows.length ? `<div class="cols">${table(rows.slice(0, half))}${table(rows.slice(half))}</div>` : table(rows);
  const title = clsText(cls) + (race ? (s.finished || state.rows[0]?.fin ? 'RACE CLASSIFICATION' : 'RUNNING ORDER') : `${s.label} RESULTS`);
  // table changes every frame; the sponsor footer is only rebuilt when the sponsor changes (no image flicker)
  if (!node.firstElementChild) node.innerHTML = '<div class="board"></div><div class="foot"></div>';
  const [board, foot] = node.children;
  board.innerHTML = `
    <div class="head"><img src="assets/egt3-mark.png" alt=""><div><h1>${title}</h1><p>${track?.name || ''} · ${race ? (s.laps ? `${s.laps} laps` : 'timed race') : s.label.toLowerCase()} · provisional</p></div></div>
    ${body}`;
  const key = segmentSponsor('results')?.logo || '';
  if (key !== resultsSponsorKey) { resultsSponsorKey = key; foot.innerHTML = presentedBy('results'); }
}
let resultsSponsorKey = null;

// ------------------------------------------------------------------ events -> toasts / winner

let lastOvertakeToast = 0;

function toast(cls, title, who, big, sub = '', extra = '', ttl = 7000) {
  if (!ui.toasts || !allowed('toasts')) return;
  const box = $('toasts');
  const t = el('div', `toast ${cls}`);
  t.innerHTML = `<div class="bar"></div><div class="body"><div class="title">${title}</div><div class="main"><div class="who">${who}</div><div class="big">${big}</div></div>${sub ? `<div class="sub">${sub}</div>` : ''}${extra}</div>`;
  box.append(t);
  while (box.children.length > 3) box.firstElementChild.remove();
  setTimeout(() => { t.classList.add('leaving'); setTimeout(() => t.remove(), 450); }, ttl);
}

const who = (c) => { const n = splitName(c.name); return `${n.first ? `<small>${n.first}</small>` : ''}${n.last}`; };

function onEvent(ev) {
  if (ev.kind === 'fastest') {
    const title = ev.session === 2 ? 'PROVISIONAL POLE' : ev.session === 3 ? 'FASTEST LAP' : 'SESSION BEST';
    const sub = ev.prevMs ? `<b>-${((ev.prevMs - ev.ms) / 1000).toFixed(3)}</b> on ${splitName(ev.prevCar?.name).last}` : '';
    const secs = (ev.sectors || []).length ? `<div class="secs">${ev.sectors.map((v) => `<span>${fmtSector(v)}</span>`).join('')}</div>` : '';
    toast('fastest', clsText(ev.cls) + title, who(ev.car), fmtLap(ev.ms), sub, secs + presentedBy('fastest'), 8000);
  } else if (ev.kind === 'overtake') {
    const now = performance.now();
    if (ev.pos > 3 && now - lastOvertakeToast < 3500) return; // keep the screen calm in busy phases
    lastOvertakeToast = now;
    toast('', `${clsText(ev.cls)}OVERTAKE`, who(ev.car), `P${ev.pos}`, `passes <b>${splitName(ev.victim.name).last}</b>`, presentedBy('overtake'));
  } else if (ev.kind === 'pit') {
    toast('pit', 'PIT STOP', who(ev.car), `${(ev.boxMs / 1000).toFixed(1)}s`, `stationary · pit lane <b>${(ev.laneMs / 1000).toFixed(1)}s</b> · stop ${ev.stops}`, presentedBy('pit'));
  } else if (ev.kind === 'flag') {
    const was = lastFlag;
    lastFlag = ev.flag;
    if (ev.flag === 100) toast('red', 'RED FLAG', ev.note || 'SESSION STOPPED', '');
    else if (ev.flag === 2) toast('yellow', 'YELLOW FLAG', ev.car ? who(ev.car) : (ev.note || 'TRACK'), '', ev.car ? 'incident involving' : 'caution');
    else if (ev.flag === 0 && (was === 2 || was === 100)) toast('green', 'TRACK CLEAR', 'GREEN FLAG', '');
    else if (ev.flag === 14) toast('white', 'FINAL LAP', 'WHITE FLAG', '');
    else if (ev.flag === 13) toast('white', 'CHEQUERED FLAG', state?.session.label || '', '');
    else if (ev.flag === 1) toast('green', 'GREEN FLAG', 'SESSION START', '');
  } else if (ev.kind === 'battle') {
    if (!ui.battles) toast('', `BATTLE FOR ${clsText(ev.cls)}P${ev.pos}`, splitName(ev.a.name).last, ev.gap.toFixed(3), `<b>${splitName(ev.b.name).last}</b> closing in`);
  } else if (ev.kind === 'session') {
    $('winner').classList.add('hidden');
    toast('', 'NEW SESSION', ev.session.label, '', track?.name || '');
  } else if (ev.kind === 'winner') {
    showWinner(ev);
  } else if (ev.kind === 'director' && ev.what === 'sponsors') {
    showSponsorBreak();
  }
}

function showWinner(ev) {
  if (!allowed('winner')) return;
  const node = $('winner');
  const n = splitName(ev.car.name);
  const pod = ev.podium.slice(1).map((c, k) => `<span>P${k + 2}<b>${splitName(c.name).last}</b></span>`).join('');
  node.innerHTML = `<div class="flag"></div><div class="inner"><div class="t">${ev.cls || 'RACE'} WINNER</div><div class="n">${n.last}</div><div class="f">${dotted(n.first, carNo(ev.car))}</div><div class="podium">${pod}</div>${presentedBy('winner')}</div>`;
  node.classList.remove('hidden');
  setTimeout(() => node.classList.add('hidden'), 10000);
}
$('winner').classList.add('hidden');

// ------------------------------------------------------------------ frame loop (timers, map smoothing, stale feed)

let prev = performance.now();
let dotsAt = 0;
function frame(now) {
  const dt = (now - prev) / 1000;
  prev = now;
  if (state) {
    if (dotsAt !== stateAt) { syncDots(); dotsAt = stateAt; }
    animateDots(dt);
    tickCard();
    setText($('sessProgress'), headerProgress());
    const stale = now - stateAt > STALE_MS || (state.bridge && state.bridge.ageMs > STALE_MS);
    stage.classList.toggle('stale', stale);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
