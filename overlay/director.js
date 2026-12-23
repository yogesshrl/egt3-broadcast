import { connectFeed, fmtLap, fmtGap, fmtClock, splitName, carNo, classColour, el } from './feed.js';

const $ = (id) => document.getElementById(id);
let ui = {};
let state = null;
let bridgeUp = false;

const feed = connectFeed(onMessage, (up) => $('feedDot').classList.toggle('on', up));

function onMessage(m) {
  if (m.type === 'hello') { ui = m.ui; bridgeUp = m.bridge; drawControls(); }
  else if (m.type === 'ui') { ui = m.ui; drawControls(); drawOrder(); }
  else if (m.type === 'bridge') bridgeUp = m.connected;
  else if (m.type === 'state') { state = m; bridgeUp = m.bridge?.connected && m.bridge.ageMs < 4000; drawOrder(); drawCameras(); }
  else if (m.type === 'event') logEvent(m);
  $('bridgeDot').classList.toggle('on', !!bridgeUp);
}

const setUi = (patch) => feed.send({ type: 'ui', patch });

// ------------------------------------------------------------------ order list

function drawOrder() {
  if (!state) return;
  const s = state.session;
  $('session').textContent = `${s.label} · ${s.kind === 3 && s.laps ? `LAP ${s.currentLap} / ${s.laps}` : fmtClock(s.timeLeft)}${state.track ? ` · ${state.track.name}` : ''}`;
  $('bridgeErr').textContent = state.bridgeError ? `Bridge error: ${state.bridgeError}` : '';
  drawClasses();
  const race = s.kind === 3;
  const pinned = ui.pinnedCar;
  // rows are updated in place: rebuilding them ten times a second would swallow clicks
  state.rows.forEach((r, k) => {
    let e = orderRows.get(r.i);
    if (!e) orderRows.set(r.i, (e = makeOrderRow(r.i)));
    e.tr.className = `${r.i === state.focus ? 'focus' : ''} ${r.i === pinned ? 'pinned' : ''}`;
    const n = splitName(r.name);
    const gap = k === 0 ? (race ? 'LEADER' : fmtLap(r.best)) : fmtGap(race ? r.int : r.gap);
    e.set(0, String(r.place));
    e.set(1, `<small>${carNo(r)}</small>${state.classes.length ? `<span class="cls" style="background:${classColour(r.cls)}">${r.cls} ${r.cplace}</span>` : ''}${n.first} <b>${n.last}</b>${r.pit ? '<span class="tag">PIT</span>' : ''}${r.out ? '<span class="tag">OUT</span>' : ''}`);
    e.set(2, gap);
    e.set(3, fmtLap(r.best));
    e.set(4, fmtLap(r.last));
    e.tr.children[3].className = `r ${r.fastest ? 'purple' : ''}`;
    e.pin.className = r.i === pinned ? 'on' : '';
    const at = $('order').children[k];
    if (at !== e.tr) $('order').insertBefore(e.tr, at || null);
  });
  const here = new Set(state.rows.map((r) => r.i));
  for (const [i, e] of orderRows) if (!here.has(i)) { e.tr.remove(); orderRows.delete(i); }
}

const orderRows = new Map();

function makeOrderRow(i) {
  const tr = el('tr');
  tr.innerHTML = '<td class="pos"></td><td class="name"></td><td class="r"></td><td class="r"></td><td class="r"></td><td class="r"></td>';
  tr.style.cursor = 'pointer';
  tr.onclick = () => feed.send({ type: 'focus', car: i });
  const pin = el('button', '', 'CARD');
  pin.title = 'Pin this driver on the driver card';
  pin.onclick = (ev) => { ev.stopPropagation(); setUi({ pinnedCar: ui.pinnedCar === i ? null : i }); };
  tr.lastElementChild.append(pin);
  const shown = [];
  const set = (k, html) => { if (shown[k] !== html) { shown[k] = html; tr.children[k].innerHTML = html; } };
  return { tr, pin, set };
}

// ------------------------------------------------------------------ controls

const WIDGETS = [['tower', 'TOWER'], ['map', 'MAP'], ['driverCard', 'DRIVER CARD'], ['battles', 'BATTLES'], ['toasts', 'ALERTS'], ['results', 'RESULTS BOARD']];
const MODES = [['auto', 'AUTO'], ['interval', 'INTERVAL'], ['gap', 'GAP'], ['best', 'BEST'], ['last', 'LAST'], ['pits', 'PITS']];
const SIZES = [[90, 'S'], [100, 'M'], [115, 'L'], [130, 'XL'], [145, 'XXL']];

let classesKey = '';
function drawClasses() {
  const key = JSON.stringify([state.classes, ui.towerClass]);
  if (key === classesKey) return;
  classesKey = key;
  $('classRow').hidden = !state.classes.length;
  const now = state.classes.includes(ui.towerClass) ? ui.towerClass : 'all';
  $('classes').replaceChildren(...['all', ...state.classes].map((c) => {
    const b = el('button', now === c ? 'on' : '', c === 'all' ? 'WHOLE FIELD' : c);
    b.onclick = () => setUi({ towerClass: c });
    return b;
  }));
}

function drawControls() {
  $('toggles').replaceChildren(...WIDGETS.map(([k, label]) => {
    const b = el('button', ui[k] ? 'on' : '', label);
    b.onclick = () => setUi({ [k]: !ui[k] });
    return b;
  }));
  $('modes').replaceChildren(...MODES.map(([k, label]) => {
    const b = el('button', ui.towerMode === k ? 'on' : '', label);
    b.onclick = () => setUi({ towerMode: k });
    return b;
  }));
  $('sizes').replaceChildren(...SIZES.map(([pct, label]) => {
    const b = el('button', (Number(ui.towerSize) || 100) === pct ? 'on' : '', `${label} ${pct}%`);
    b.onclick = () => setUi({ towerSize: pct });
    return b;
  }));
  $('autoCar').className = ui.autoDirector ? 'on' : '';
  $('autoShot').className = ui.autoCamera ? 'on' : '';
  $('incidents').className = ui.camIncidents ? 'on' : '';
  $('camKeys').className = ui.camKeys ? 'on' : '';
  $('paces').replaceChildren(...PACES.map(([k, label]) => {
    const b = el('button', ui.camPace === k ? 'on' : '', label);
    b.onclick = () => setUi({ camPace: k });
    return b;
  }));
  $('autoShots').replaceChildren(...SHOTS.filter(([id]) => id !== 'free' && (!state?.cam?.only || state.cam.only.includes(id))).map(([id, label]) => {
    const on = (ui.camShots || []).includes(id);
    const b = el('button', on ? 'on' : '', label);
    b.onclick = () => setUi({ camShots: on ? ui.camShots.filter((x) => x !== id) : [...(ui.camShots || []), id] });
    return b;
  }));
  drawCameras();
  $('unpin').className = ui.pinnedCar == null ? 'on' : '';
}
$('autoCar').onclick = () => setUi({ autoDirector: !ui.autoDirector });
$('autoShot').onclick = () => setUi({ autoCamera: !ui.autoCamera });
$('incidents').onclick = () => setUi({ camIncidents: !ui.camIncidents });
$('camKeys').onclick = () => setUi({ camKeys: !ui.camKeys });
$('prevCar').onclick = () => feed.send({ type: 'cam-ask', step: -1 });
$('nextCar').onclick = () => feed.send({ type: 'cam-ask', step: 1 });
$('leaderCar').onclick = () => feed.send({ type: 'cam-ask', leader: true });
$('resume').onclick = () => feed.send({ type: 'cam-ask', resume: true });
$('unpin').onclick = () => setUi({ pinnedCar: null });
$('resync').onclick = () => feed.send({ type: 'resync' });
$('sponsorBreak').onclick = () => feed.send({ type: 'trigger', what: 'sponsors' });

// ------------------------------------------------------------------ cameras

// same names and order as server/cameras.js
const SHOTS = [['tv', 'TV'], ['heli', 'HELICOPTER'], ['drone', 'DRONE'], ['chase', 'CHASE'], ['far', 'CHASE FAR'], ['lookback', 'LOOK BACK'], ['cockpit', 'COCKPIT'],
  ['bonnet', 'BONNET'], ['bumper', 'BUMPER'], ['dash', 'DASH'], ['car', 'F6 CAR'], ['orbit', 'GRID ORBIT'], ['free', 'FREE']];
const PACES = [['calm', 'CALM 14-34 s'], ['normal', 'NORMAL 9-22 s'], ['fast', 'FAST 6-14 s']];
let shotsKey = '';

// One button per camera; a track with several TV sets and a car with several F6 cameras get one each.
function shotButtons(cam) {
  return SHOTS.flatMap(([id, label]) => {
    if (cam?.only && !cam.only.includes(id)) return [];
    const n = id === 'tv' ? cam?.sets : id === 'car' ? cam?.carCams : null;
    if (n === null) return [{ shot: id, label, off: id === 'free' && cam?.free === false }];
    if (n === 0) return [{ shot: id, label, off: true }];
    return Array.from({ length: Math.min(12, n || 1) }, (_, k) => ({ shot: `${id}:${k}`, label: n > 1 ? `${label} ${k + 1}` : label }));
  });
}

function drawCameras() {
  const cam = state?.cam;
  $('keysRow').hidden = state?.game === 'lmu'; // the keypad works through the AC app
  // built once per track and car: rebuilding on every cut would swallow a click that lands on one
  const key = JSON.stringify([cam?.sets, cam?.carCams, cam?.free, cam?.only]);
  if (key !== shotsKey) {
    shotsKey = key;
    drawControls(); // which cameras the automatic one may use
    $('shots').replaceChildren(...shotButtons(cam).map(({ shot, label, off }) => {
      const b = el('button', '', state?.game === 'lmu' && shot === 'car:0' ? 'ONBOARD' : label);
      b.dataset.shot = shot;
      b.disabled = !!off;
      b.onclick = () => feed.send({ type: 'camera', shot });
      return b;
    }));
  }
  for (const b of $('shots').children) b.classList.toggle('on', b.dataset.shot === cam?.shot);
  const tag = $('airTag');
  tag.textContent = state?.held ? 'REPLAY' : 'ON AIR';
  tag.classList.toggle('replay', !!state?.held);
  $('airCar').textContent = cam?.driver || '';
  $('airShot').textContent = cam?.label || (cam?.shot ? 'OTHER CAMERA' : '');
  $('airWhy').textContent = cam?.reason || '';
  $('resume').hidden = !(cam?.hold > 0);
  $('resume').textContent = `YOUR CHOICE FOR ${cam?.hold} s · BACK TO AUTOMATIC`;
  $('camErr').textContent = [cam?.err, cam?.failed?.length ? `The game did not switch to: ${cam.failed.map((f) => SHOTS.find(([id]) => id === f)?.[1]).join(', ')}. The automatic camera skips it.` : ''].filter(Boolean).join(' ');
}

// ------------------------------------------------------------------ event log

function logEvent(ev) {
  const n = (c) => (c ? splitName(c.name).last : '');
  const text = {
    fastest: () => `${n(ev.car)} ${fmtLap(ev.ms)}`,
    overtake: () => `${n(ev.car)} passes ${n(ev.victim)} for ${ev.cls ? `${ev.cls} ` : ''}P${ev.pos}`,
    pit: () => `${n(ev.car)} stationary ${(ev.boxMs / 1000).toFixed(1)}s`,
    battle: () => `${ev.cls ? `${ev.cls} ` : ''}P${ev.pos} ${n(ev.a)} vs ${n(ev.b)} (${ev.gap.toFixed(3)})`,
    flag: () => `${{ 0: 'clear', 1: 'green', 2: 'yellow', 13: 'chequered', 14: 'white', 100: 'red' }[ev.flag] || `flag ${ev.flag}`}${ev.note ? ` (${ev.note})` : ''}${ev.car ? ` (${n(ev.car)})` : ''}`,
    winner: () => `${n(ev.car)} wins${ev.cls ? ` ${ev.cls}` : ''}`,
    session: () => ev.session.label,
    director: () => ev.what,
  }[ev.kind];
  if (!text) return;
  const d = el('div');
  d.innerHTML = `<time>${new Date().toLocaleTimeString()}</time><b class="${ev.kind}">${ev.kind.toUpperCase()}</b> ${text()}`;
  $('log').prepend(d);
  while ($('log').children.length > 60) $('log').lastElementChild.remove();
}

// ------------------------------------------------------------------ preview scaling

function fitPreview() {
  const box = $('preview');
  box.querySelector('iframe').style.transform = `scale(${box.clientWidth / 1920})`;
}
addEventListener('resize', fitPreview);
fitPreview();
