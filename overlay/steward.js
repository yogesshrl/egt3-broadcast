import { connectFeed, fmtLap, fmtGap, fmtClock, splitName, carNo, el } from './feed.js';

const $ = (id) => document.getElementById(id);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Names and message text come from players: never put them into HTML unescaped.
const esc = (s) => String(s ?? '').replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);

let state = null;        // timing snapshot
let rc = null;           // race control snapshot
let settings = null;
let track = null;
let bridge = {};
let bridgeUp = false;
let currentTab = 'incidents';
let reqSeq = 1;
const waiting = new Map();
const seenIncidents = new Set();
let firstRc = true;

const KIND_LABEL = {
  contact: 'CONTACT', wall: 'WALL', off: 'OFF TRACK', spin: 'SPIN', stopped: 'STOPPED', rejoin: 'REJOIN',
  speeding: 'SPEEDING', 'yellow-pass': 'PASS UNDER YELLOW', manual: 'STEWARD MARK', cut: 'TRACK LIMITS', 'pit-speeding': 'PIT SPEED',
};
const OPEN = new Set(['new', 'watching', 'investigating']);
const YELLOWISH = new Set(['fcy', 'fcy-ending', 'vsc', 'vsc-ending', 'sc', 'sc-catch', 'sc-passaround', 'sc-ordering', 'sc-in', 'sc-pace', 'ready-green']);

// ------------------------------------------------------------------ connection

const feed = connectFeed(onMessage, (up) => $('feedDot').classList.toggle('on', up), '?role=steward');

function request(msg) {
  const req = reqSeq++;
  feed.send({ ...msg, req });
  return new Promise((resolve, reject) => {
    waiting.set(req, { resolve, reject });
    setTimeout(() => { if (waiting.delete(req)) reject(new Error('No answer from the eGT3 server')); }, 60000);
  });
}

function act(msg) {
  return request(msg).catch((err) => { toast(err.message); throw err; });
}

function onMessage(m) {
  switch (m.type) {
    case 'hello': bridgeUp = m.bridge; break;
    case 'bridge': bridgeUp = m.connected; break;
    case 'track': track = m; drawMap(); break;
    case 'state':
      state = m;
      bridgeUp = m.bridge?.connected && m.bridge.ageMs < 4000;
      drawHeader();
      if (currentTab === 'live') drawTiming();
      if (currentTab === 'map') drawMap();
      fillCarSelects();
      break;
    case 'rc':
      rc = m;
      if (m.bridge) bridge = m.bridge;
      for (const inc of m.incidents) {
        if (!firstRc && !seenIncidents.has(inc.id)) onNewIncident(inc);
        seenIncidents.add(inc.id);
      }
      firstRc = false;
      drawAll();
      break;
    case 'rc-bridge': bridge = m.bridge; drawHeader(); break;
    case 'rc-replay':
      bridge.replay = m.status === 'live' ? 'live' : m.status === 'unavailable' ? bridge.replay : 'replay';
      if (m.error) toast(m.error);
      drawHeader();
      break;
    case 'rc-settings':
      settings = m.settings;
      if (!formDirty) fillSettings();
      drawControls();
      break;
    case 'rc-ok': {
      const w = waiting.get(m.req);
      if (w) { waiting.delete(m.req); w.resolve(m.result); }
      break;
    }
    case 'rc-error': {
      const w = waiting.get(m.req);
      if (w) { waiting.delete(m.req); w.reject(new Error(m.error)); } else toast(m.error);
      break;
    }
    default: break;
  }
  $('bridgeDot').classList.toggle('on', !!bridgeUp);
}

function drawAll() {
  drawHeader();
  drawIncidents();
  drawControls();
  drawPenalties();
  drawLog();
  if (currentTab === 'live') drawTiming();
  if (currentTab === 'map') drawMap();
}

// ------------------------------------------------------------------ tabs

for (const b of $$('#tabs button')) {
  b.onclick = () => showTab(b.dataset.tab);
}
function showTab(tab) {
  currentTab = tab;
  for (const b of $$('#tabs button')) b.classList.toggle('on', b.dataset.tab === tab);
  for (const s of $$('.tab')) s.classList.toggle('on', s.id === `tab-${tab}`);
  if (tab === 'live') drawTiming();
  if (tab === 'map') drawMap();
  if (tab === 'results') loadResults();
}

// ------------------------------------------------------------------ header

const label = (i) => state?.rows.find((r) => r.i === i) || null;

function drawHeader() {
  if (state) {
    const s = state.session;
    $('session').textContent = `${s.label} · ${s.kind === 3 && s.laps ? `LAP ${s.currentLap} / ${s.laps}` : fmtClock(s.timeLeft)}${state.track ? ` · ${state.track.name}` : ''}`;
  }
  if (rc) {
    const st = rc.flag.state;
    const pill = $('flagPill');
    pill.textContent = rc.flagText + (rc.flag.speed && st !== 'green' ? ` · ${rc.flag.speed}` : '');
    pill.className = `flag-pill ${st === 'green' ? 'green' : st === 'red' ? 'red' : 'yellow'}`;
    const cars = state?.rows.length || 0;
    const net = $('netStatus');
    net.textContent = rc.me.online
      ? `ONLINE · ${rc.stewards.length + 1} STEWARD${rc.stewards.length ? 'S' : ''} · ${rc.scripts.length}/${cars} DRIVERS WITH eGT3`
      : 'OFFLINE · NOTHING SENT TO DRIVERS';
    net.classList.toggle('on', rc.me.online);
    net.title = rc.stewards.length ? `Other stewards: ${rc.stewards.map((s) => s.name).join(', ')}` : '';
  }
  const inReplay = bridge.replay === 'replay' || bridge.replayActive;
  $('replayStatus').textContent = inReplay ? 'REPLAY' : bridge.replayFrames > 0 ? 'LIVE' : 'NO REPLAY RECORDING';
  $('replayStatus').classList.toggle('on', inReplay);
  $('liveBtn').classList.toggle('hidden', !inReplay);
}
$('liveBtn').onclick = () => act({ type: 'rc-live' });

// ------------------------------------------------------------------ incidents

let statusFilter = localStorage.getItem('egt3.rc.status') || 'open';
const hiddenKinds = new Set(JSON.parse(localStorage.getItem('egt3.rc.hiddenKinds') || '["off"]'));

for (const b of $$('#statusFilter button')) {
  b.classList.toggle('on', b.dataset.v === statusFilter);
  b.onclick = () => {
    statusFilter = b.dataset.v;
    localStorage.setItem('egt3.rc.status', statusFilter);
    for (const x of $$('#statusFilter button')) x.classList.toggle('on', x === b);
    drawIncidents();
  };
}

function drawKindChips() {
  const counts = {};
  for (const inc of rc?.incidents || []) counts[inc.kind] = (counts[inc.kind] || 0) + 1;
  const box = $('kindFilter');
  box.replaceChildren(...Object.entries(KIND_LABEL).filter(([k]) => counts[k] || !hiddenKinds.has(k)).map(([k, text]) => {
    const l = el('label', hiddenKinds.has(k) ? '' : 'on', `${text}${counts[k] ? ` ${counts[k]}` : ''}`);
    l.onclick = () => {
      if (hiddenKinds.has(k)) hiddenKinds.delete(k); else hiddenKinds.add(k);
      localStorage.setItem('egt3.rc.hiddenKinds', JSON.stringify([...hiddenKinds]));
      drawIncidents();
    };
    return l;
  }));
}

function carHtml(d) {
  const n = splitName(d.name);
  return `<small>${esc(carNo(d))}</small>${esc(n.last)}`;
}

function clockOf(ms) {
  if (ms === null || ms === undefined) return '';
  const neg = ms < 0;
  const s = Math.floor(Math.abs(ms) / 1000);
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return `${neg ? '-' : ''}${h ? `${h}:${String(mm).padStart(2, '0')}` : mm}:${ss}`;
}

// While the pointer is over the list, rows never move: new incidents wait behind a "show" bar, so a
// steward can't click a button on one incident and hit the one that just slid under the cursor.
let listHover = false;
let shownIds = null;
$('incidents').addEventListener('mouseenter', () => { listHover = true; shownIds = [...$$('.inc')].map((r) => Number(r.dataset.id)); });
$('incidents').addEventListener('mouseleave', () => { listHover = false; shownIds = null; drawIncidents(); });

function drawIncidents() {
  if (!rc) return;
  drawKindChips();
  let list = rc.incidents.filter((x) => !hiddenKinds.has(x.kind) && (statusFilter === 'all' || (statusFilter === 'open') === OPEN.has(x.status)));
  let waitingNew = 0;
  if (listHover && shownIds) {
    const byId = new Map(rc.incidents.map((x) => [x.id, x]));
    waitingNew = list.filter((x) => !shownIds.includes(x.id)).length;
    // keep exactly the rows on screen, in the same order, with fresh status
    list = shownIds.map((id) => byId.get(id)).filter(Boolean);
  }
  const open = rc.incidents.filter((x) => OPEN.has(x.status) && !hiddenKinds.has(x.kind)).length;
  $('openCount').textContent = open ? String(open) : '';
  const box = $('incidents');
  if (!list.length && !waitingNew) {
    box.replaceChildren(el('div', 'empty', statusFilter === 'open' ? 'No open incidents. Contacts, spins, wall hits and track limits appear here as they happen.' : 'Nothing here yet.'));
    return;
  }
  const clipBusy = !!rc && !!(rc.obs?.clip);
  const rows = list.map((inc) => {
    const row = el('div', `inc ${inc.status}`);
    row.dataset.id = inc.id;
    const speed = inc.speed !== null && inc.speed !== undefined ? `${Math.round(inc.speed)} km/h` : '';
    const sources = inc.sources.length > 1 ? `${inc.reports} reports` : inc.sources[0] === rc.me.sid ? 'seen by you' : 'reported';
    const clips = (inc.clips || []).map((c) => c.file ? `clip: ${esc(c.file.split(/[\\/]/).pop())}` : 'clip saved').join(', ');
    row.innerHTML = `
      <div class="when"><b>${inc.lap !== null && inc.lap !== undefined ? `LAP ${inc.lap + 1}` : '&nbsp;'}</b>${clockOf(inc.t)}</div>
      <div class="what">
        <div><span class="kind ${esc(inc.kind)}">${esc(KIND_LABEL[inc.kind] || inc.kind)}</span><span class="drivers">${inc.drivers.map(carHtml).join(' &nbsp;vs&nbsp; ')}</span></div>
        <div class="meta">
          ${speed ? `<span class="sev-${esc(inc.severity)}">${speed}${inc.severity !== 'unknown' ? ` · ${esc(inc.severity)}` : ''}</span> · ` : ''}
          ${esc(sources)}${inc.flag && inc.flag !== 'green' ? ` · under ${esc(inc.flag.toUpperCase())}` : ''}${inc.note ? ` · ${esc(inc.note)}` : ''}${clips ? ` · ${clips}` : ''}
        </div>
        <div class="state">${esc(inc.status.replace('-', ' '))}${inc.by ? ` · ${esc(inc.by)}` : ''}</div>
      </div>
      <div class="acts"></div>`;
    const acts = row.querySelector('.acts');
    const btn = (text, fn, cls = '', disabled = false) => {
      const b = el('button', cls, text);
      b.disabled = disabled;
      b.onclick = fn;
      acts.append(b);
    };
    btn('WATCH', () => act({ type: 'rc-watch', incident: inc.id }), '', !bridgeUp);
    btn('CLIP', () => clip(inc), '', !bridgeUp || clipBusy);
    if (inc.status !== 'investigating') btn('INVESTIGATE', () => decide(inc, 'investigating'));
    btn('NO ACTION', () => decide(inc, 'no-action'));
    btn('RACING INC.', () => decide(inc, 'racing-incident'));
    btn('PENALTY', () => openPenalty({ cars: inc.cars, incident: inc }), 'primary');
    if (inc.status !== 'dismissed') btn('DISMISS', () => decide(inc, 'dismissed'));
    return row;
  });
  if (waitingNew) {
    const bar = el('button', 'newbar', `${waitingNew} NEW INCIDENT${waitingNew > 1 ? 'S' : ''}: SHOW`);
    bar.onclick = () => { shownIds = null; listHover = false; drawIncidents(); listHover = true; shownIds = [...$$('.inc')].map((r) => Number(r.dataset.id)); };
    rows.unshift(bar);
  }
  box.replaceChildren(...rows);
}

function decide(inc, status) {
  act({ type: 'rc', action: 'decision', incident: inc.id, status });
}

async function clip(inc) {
  toast('Recording clip: AC jumps to the replay, OBS records it...', true);
  try {
    const r = await act({ type: 'rc-clip', incident: inc.id });
    toast(r?.file ? `Clip saved: ${r.file}` : 'Clip recorded', true);
  } catch { /* toast already shown */ }
}

function onNewIncident(inc) {
  if (settings?.sound === false) return;
  if (settings?.notify && settings.notify[inc.kind] === false) return;
  if (hiddenKinds.has(inc.kind)) return;
  beep(inc.kind === 'contact' && inc.severity === 'heavy' ? 2 : 1);
  requestAnimationFrame(() => document.querySelector(`.inc[data-id="${inc.id}"]`)?.classList.add('flash'));
}

let audio = null;
function beep(times) {
  try {
    audio = audio || new AudioContext();
    for (let k = 0; k < times; k++) {
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, audio.currentTime + k * 0.18);
      g.gain.exponentialRampToValueAtTime(0.25, audio.currentTime + k * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + k * 0.18 + 0.14);
      o.connect(g).connect(audio.destination);
      o.start(audio.currentTime + k * 0.18);
      o.stop(audio.currentTime + k * 0.18 + 0.16);
    }
  } catch { /* audio blocked until the page is clicked once */ }
}

$('stampBtn').onclick = () => {
  if (!state) return;
  act({ type: 'rc', action: 'stamp', car: state.focus, text: 'Marked by steward' }).then(() => toast(`Marked ${label(state.focus)?.name || 'camera car'}`, true));
};

// ------------------------------------------------------------------ live timing

// The table is rebuilt ten times a second: hold that while a button is pressed, or the click gets lost.
let pressing = false;
$('timing').addEventListener('pointerdown', () => { pressing = true; });
for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, () => setTimeout(() => { pressing = false; }, 0));

function drawTiming() {
  if (!state || pressing) return;
  const race = state.session.kind === 3;
  const pens = rc ? rc.penalties : [];
  const scripts = new Set(rc?.scripts || []);
  $('timing').replaceChildren(...state.rows.map((r, k) => {
    const tr = el('tr', `click${r.i === state.focus ? ' focus' : ''}`);
    const mine = pens.filter((p) => p.car === r.i && p.status !== 'revoked');
    const serving = mine.filter((p) => p.status === 'to-serve').length;
    const secs = mine.filter((p) => p.type === 'time' || p.status === 'converted').reduce((s, p) => s + p.seconds, 0);
    const tl = rc?.trackLimits?.[r.i] || 0;
    const sid = rc?.sids?.[r.i];
    tr.innerHTML = `<td><b>${r.place}</b></td><td>${esc(r.number)}</td><td>${esc(r.name)}${r.pit ? ' <span class="tag pit">PIT</span>' : ''}${r.out ? ' <span class="tag">OUT</span>' : ''}</td>
      <td class="r">${k === 0 ? (race ? 'LEADER' : fmtLap(r.best)) : esc(fmtGap(r.gap))}</td><td class="r">${k === 0 ? '' : esc(fmtGap(race ? r.int : r.gap))}</td>
      <td class="r">${fmtLap(r.last)}</td><td class="r ${r.fastest ? 'purple' : ''}">${fmtLap(r.best)}</td><td class="r">${r.lap}</td>
      <td>${r.pitCount || ''}</td><td>${tl || ''}</td>
      <td>${serving ? `<span class="tag serve">SERVE ${serving}</span>` : ''}${secs ? ` <span class="tag applied">+${secs}s</span>` : ''}</td>
      <td>${sid !== undefined && scripts.has(sid) ? '<span class="tag ok">YES</span>' : ''}</td><td></td>`;
    tr.onclick = () => feed.send({ type: 'focus', car: r.i });
    const cell = tr.lastElementChild;
    const pen = el('button', 'mini', 'PENALTY');
    pen.onclick = (e) => { e.stopPropagation(); openPenalty({ cars: [r.i] }); };
    const msg = el('button', 'mini', 'MESSAGE');
    msg.onclick = (e) => { e.stopPropagation(); $('msgTo').value = String(r.i); showTab('messages'); $('msgText').focus(); };
    cell.append(pen, ' ', msg);
    return tr;
  }));
}

// ------------------------------------------------------------------ controls

const KEY_NAMES = { 112: 'F1', 113: 'F2', 114: 'F3', 115: 'F4', 116: 'F5', 117: 'F6', 118: 'F7', 119: 'F8', 120: 'F9', 121: 'F10', 122: 'F11', 123: 'F12', 32: 'Space', 13: 'Enter' };
const keyName = (hk) => (hk && hk.key ? `${hk.ctrl ? 'Ctrl+' : ''}${hk.shift ? 'Shift+' : ''}${KEY_NAMES[hk.key] || String.fromCharCode(hk.key)}` : '');
const HOTKEY_FOR = { fcy: 'fcy', vsc: 'vsc', sc: 'sc', green: 'green' };

function drawControls() {
  if (settings) {
    for (const [id, k] of [['spd-fcy', 'fcySpeed'], ['spd-vsc', 'vscSpeed'], ['spd-sc', 'scSpeed']]) {
      if (document.activeElement !== $(id) && !$(id).value) $(id).value = settings[k];
    }
  }
  for (const b of $$('[data-flag]')) {
    if (!b.dataset.label) b.dataset.label = b.textContent;
    const hk = settings?.hotkeys?.[HOTKEY_FOR[b.dataset.flag]];
    b.innerHTML = esc(b.dataset.label) + (hk?.key ? `<kbd>${esc(keyName(hk))}</kbd>` : '');
    b.classList.toggle('on', rc?.flag.state === b.dataset.flag);
  }
  if (rc) {
    const st = rc.flag.state;
    const box = $('nowFlag');
    box.className = `now-flag ${st === 'green' ? '' : st === 'red' ? 'red' : 'yellow'}`;
    box.innerHTML = `${esc(rc.flagText)}${rc.flag.speed && st !== 'green' ? ` · ${rc.flag.speed} KM/H` : ''}<small>${rc.flag.by ? `Set by ${esc(rc.flag.by)}` : 'Racing'}${rc.flag.text ? ` · ${esc(rc.flag.text)}` : ''}</small>`;
  }
}

for (const b of $$('[data-flag]')) {
  b.onclick = () => {
    const state = b.dataset.flag;
    if (state === 'red' && !confirm('Show RED FLAG to every driver?')) return;
    const group = state.startsWith('fcy') ? 'spd-fcy' : state.startsWith('vsc') ? 'spd-vsc' : state.startsWith('sc') || state === 'ready-green' ? 'spd-sc' : null;
    const speed = group ? Number($(group).value) || undefined : 0;
    act({ type: 'rc', action: 'flag', state, speed, text: $('flagText').value.trim() });
  };
}

// ------------------------------------------------------------------ penalties

const PEN_LABEL = { warning: 'Warning', 'black-white': 'Black & white flag', time: 'Time', 'drive-through': 'Drive-through', 'stop-go': 'Stop-go', positions: 'Place drop', dsq: 'DSQ' };

function penText(p) {
  if (p.type === 'time') return `${p.seconds}s time penalty`;
  if (p.type === 'stop-go') return `${p.status === 'converted' ? '' : `${p.seconds}s `}stop-go${p.status === 'converted' ? ` → ${p.seconds}s` : ''}`;
  if (p.type === 'drive-through') return `Drive-through${p.status === 'converted' ? ` → ${p.seconds}s` : ''}`;
  if (p.type === 'positions') return `${p.seconds} place drop`;
  return PEN_LABEL[p.type] || p.type;
}

function drawPenalties() {
  if (!rc) return;
  const serving = rc.penalties.filter((p) => p.status === 'to-serve').length;
  $('servingCount').textContent = serving ? String(serving) : '';
  $('lapsLeft').textContent = rc.lapsLeft !== null && rc.lapsLeft !== undefined ? `${rc.lapsLeft} laps left: drive-throughs and stop-gos in the last lap become time` : '';
  const box = $('penalties');
  if (!rc.penalties.length) {
    const tr = el('tr');
    tr.innerHTML = '<td colspan="7" class="hint">No penalties this session.</td>';
    box.replaceChildren(tr);
    return;
  }
  box.replaceChildren(...rc.penalties.map((p) => {
    const tr = el('tr');
    const st = { 'to-serve': `<span class="tag serve">SERVE BY END OF LAP ${p.deadlineLap}</span>`, served: '<span class="tag ok">SERVED</span>', converted: '<span class="tag applied">CONVERTED</span>', applied: '<span class="tag applied">APPLIED</span>', revoked: '<span class="tag revoked">REVOKED</span>' }[p.status] || esc(p.status);
    tr.innerHTML = `<td>${new Date(p.at).toLocaleTimeString()}</td><td>${esc(carNo(p.driver))} ${esc(p.driver.name)}</td><td>${esc(penText(p))}</td><td>${esc(p.reason)}</td><td>${st}</td><td>${esc(p.by)}</td><td></td>`;
    const cell = tr.lastElementChild;
    const add = (text, fn, cls = 'mini') => { const b = el('button', cls, text); b.onclick = fn; cell.append(b, ' '); };
    if (p.status === 'to-serve') {
      add('SERVED', () => act({ type: 'rc', action: 'penalty-status', penalty: p.id, status: 'served' }));
      add('CONVERT', () => {
        const secs = Number(prompt('Convert to a time penalty of how many seconds?', p.type === 'drive-through' ? settings?.convertDT ?? 25 : (settings?.convertSG ?? 35) + p.seconds));
        if (secs > 0) act({ type: 'rc', action: 'penalty-status', penalty: p.id, status: 'converted', seconds: secs });
      });
    }
    if (p.status !== 'revoked') {
      add('REVOKE', () => { if (confirm(`Revoke: ${penText(p)} for ${p.driver.name}?`)) act({ type: 'rc', action: 'penalty-status', penalty: p.id, status: 'revoked' }); }, 'mini danger');
    }
    return tr;
  }));
}

$('newPenalty').onclick = () => openPenalty({ cars: state?.focus !== undefined ? [state.focus] : [] });

let penaltyFor = null;
function openPenalty({ cars = [], incident = null }) {
  if (!state) return toast('No timing data yet');
  penaltyFor = incident;
  const f = $('penaltyForm');
  const first = cars.map(label).filter(Boolean);
  const rest = state.rows.filter((r) => !cars.includes(r.i));
  f.car.replaceChildren(...[...first, ...rest].map((r) => {
    const o = el('option', '', `${carNo(r)} ${r.name}${cars.includes(r.i) ? ' (involved)' : ''}`);
    o.value = String(r.i);
    return o;
  }));
  f.laps.value = settings?.dtLaps ?? 3;
  f.reason.value = incident && incident.kind === 'contact' ? 'Causing a collision' : incident?.kind === 'cut' ? 'Track limits'
    : incident?.kind === 'yellow-pass' ? 'Overtaking under yellow' : incident?.kind === 'speeding' ? 'Speeding under FCY / VSC / safety car' : '';
  $('penaltyIncident').textContent = incident ? `For: ${KIND_LABEL[incident.kind] || incident.kind}, lap ${(incident.lap ?? 0) + 1}, ${incident.drivers.map((d) => d.name).join(' vs ')}` : '';
  penaltyType();
  $('penaltyDlg').showModal();
}

function penaltyType() {
  const f = $('penaltyForm');
  const t = f.type.value;
  $('secondsRow').classList.toggle('hidden', !['time', 'stop-go', 'positions'].includes(t));
  $('secondsRow').firstChild.textContent = t === 'positions' ? 'Places ' : 'Seconds ';
  if (t === 'stop-go' && (!f.seconds.value || f.seconds.value === '5')) f.seconds.value = settings?.sgSeconds ?? 10;
  if (t === 'positions' && Number(f.seconds.value) > 10) f.seconds.value = 3;
  $('lapsRow').classList.toggle('hidden', !['drive-through', 'stop-go'].includes(t));
}
$('penaltyForm').type.onchange = penaltyType;

$('penaltyDlg').addEventListener('close', () => {
  if ($('penaltyDlg').returnValue !== 'ok') return;
  const f = $('penaltyForm');
  // the message's own "type" is 'rc', so the penalty type travels as penaltyType
  act({
    type: 'rc', action: 'penalty', penaltyType: f.type.value, car: Number(f.car.value), seconds: Number(f.seconds.value) || 0,
    laps: Number(f.laps.value) || undefined, reason: f.reason.value.trim(), incident: penaltyFor?.id ?? null,
  }).then(() => toast('Penalty issued', true)).catch(() => {});
});

// ------------------------------------------------------------------ messages + admin

function fillCarSelects() {
  if (!state) return;
  const sig = state.rows.map((r) => `${r.i}:${r.name}`).join('|');
  if (fillCarSelects.sig === sig) return;
  fillCarSelects.sig = sig;
  const opts = (withAll) => [
    ...(withAll ? [Object.assign(el('option', '', 'Everyone'), { value: '' })] : []),
    ...state.rows.map((r) => Object.assign(el('option', '', `${carNo(r)} ${r.name}`.trim()), { value: String(r.i) })),
  ];
  for (const [id, all] of [['msgTo', true], ['voiceTo', true], ['adminCar', false]]) {
    const keep = $(id).value;
    $(id).replaceChildren(...opts(all));
    if ([...$(id).options].some((o) => o.value === keep)) $(id).value = keep;
  }
}

$('msgSend').onclick = () => {
  const text = $('msgText').value.trim();
  if (!text) return;
  const to = $('msgTo').value;
  act({ type: 'rc', action: 'message', car: to === '' ? null : Number(to), style: Number($('msgStyle').value), text })
    .then(() => { $('msgText').value = ''; toast('Message sent', true); }).catch(() => {});
};
$('msgText').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('msgSend').click(); });

for (const b of $$('[data-admin]')) {
  b.onclick = () => {
    const i = Number($('adminCar').value);
    const sid = rc?.sids?.[i];
    const who = label(i)?.name || '';
    let cmd = null;
    if (b.dataset.admin === 'kick' && sid !== undefined && confirm(`Kick ${who} from the server?`)) cmd = `/kick_id ${sid}`;
    if (b.dataset.admin === 'ban' && sid !== undefined && confirm(`BAN ${who} from the server? This lasts until the ban list is edited.`)) cmd = `/ban_id ${sid}`;
    if (b.dataset.admin === 'next' && confirm('Skip to the next session for everyone?')) cmd = '/next_session';
    if (b.dataset.admin === 'restart' && confirm('Restart the session for everyone?')) cmd = '/restart_session';
    if (cmd) act({ type: 'rc-chat', text: cmd }).then(() => toast(`Sent ${cmd}`, true)).catch(() => {});
  };
}
$('adminSend').onclick = () => {
  const cmd = $('adminCmd').value.trim();
  if (!cmd) return;
  if (!confirm(`Send "${cmd}" to the server chat?`)) return;
  act({ type: 'rc-chat', text: cmd }).then(() => { $('adminCmd').value = ''; toast(`Sent ${cmd}`, true); }).catch(() => {});
};

// ------------------------------------------------------------------ log

function drawLog() {
  if (!rc) return;
  $('log').replaceChildren(...rc.log.map((l) => {
    const d = el('div', `k-${l.kind}`);
    const to = l.to ? ` → ${esc(carNo(l.to))} ${esc(l.to.name)}` : '';
    d.innerHTML = `<time>${new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time><b>${esc(l.kind.toUpperCase())}</b>${esc(l.text)}${to} <span class="by">${esc(l.by || '')}</span>`;
    return d;
  }));
}

// ------------------------------------------------------------------ map

function drawMap() {
  const svg = $('map');
  if (!track?.points?.length || currentTab !== 'map') return;
  const pts = track.points;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); }
  const scale = Math.min(940 / (maxX - minX || 1), 640 / (maxZ - minZ || 1));
  const ox = (1000 - (maxX - minX) * scale) / 2, oz = (700 - (maxZ - minZ) * scale) / 2;
  const P = (x, z) => [ox + (x - minX) * scale, oz + (z - minZ) * scale];
  const d = pts.map(([x, z], k) => `${k ? 'L' : 'M'}${P(x, z).map((v) => v.toFixed(1)).join(',')}`).join('') + 'Z';
  const marks = (rc?.incidents || []).filter((x) => Date.now() - x.at < 600000 && x.spl !== null && x.spl !== undefined).slice(0, 25).map((inc) => {
    const p = pts[Math.min(pts.length - 1, Math.max(0, Math.floor(inc.spl * pts.length)))];
    const [x, y] = P(p[0], p[1]);
    return `<g class="mark" data-id="${inc.id}"><circle cx="${x}" cy="${y}" r="16"/><text x="${x + 20}" y="${y - 14}">${esc(KIND_LABEL[inc.kind] || inc.kind)}</text></g>`;
  }).join('');
  const cars = (state?.rows || []).map((r) => {
    const [x, y] = P(r.x, r.z);
    const fill = r.i === state.focus ? '#ff6a13' : '#2b313b';
    return `<g class="car"><circle cx="${x}" cy="${y}" r="11" fill="${fill}"/><text x="${x}" y="${y}">${r.place}</text></g>`;
  }).join('');
  svg.innerHTML = `<path class="road" d="${d}"/><path class="road-in" d="${d}"/>${marks}${cars}`;
  for (const g of $$('.mark', svg)) {
    g.onclick = () => {
      statusFilter = 'all';
      for (const x of $$('#statusFilter button')) x.classList.toggle('on', x.dataset.v === 'all');
      showTab('incidents');
      drawIncidents();
      const row = document.querySelector(`.inc[data-id="${g.dataset.id}"]`);
      row?.scrollIntoView({ block: 'center' });
      row?.classList.add('flash');
    };
  }
}

// ------------------------------------------------------------------ results

async function loadResults() {
  if (currentTab !== 'results') return;
  try {
    const res = await fetch('/api/rc/results.json');
    const data = await res.json();
    $('resultsTitle').textContent = `${data.session} · ${state?.session.finished ? 'FINAL' : 'PROVISIONAL'}`;
    $('results').replaceChildren(...data.rows.map((r) => {
      const tr = el('tr');
      const gap = r.lapsDown > 0 ? `+${r.lapsDown} lap${r.lapsDown > 1 ? 's' : ''}` : r.gapMs ? `+${(r.gapMs / 1000).toFixed(3)}` : '';
      const notes = r.penalties.filter((p) => p.status !== 'revoked').map((p) => `${PEN_LABEL[p.type] || p.type}${p.seconds ? ` ${p.seconds}` : ''} (${p.status})`).join('; ');
      tr.innerHTML = `<td><b>${esc(r.place)}</b>${r.changed ? ' <span class="tag applied">MOVED</span>' : ''}</td><td>${esc(r.driver.number)}</td><td>${esc(r.driver.name)}</td><td class="r">${r.laps}</td>
        <td class="r">${fmtTotal(r.totalMs)}</td><td class="r">${r.penaltySec ? `+${r.penaltySec}s` : ''}</td><td class="r">${fmtTotal(r.timedMs)}</td><td class="r">${esc(gap)}</td>
        <td class="r">${fmtLap(r.best)}</td><td>${esc(notes)}</td>`;
      return tr;
    }));
  } catch (err) {
    toast(`Results: ${err.message}`);
  }
}
setInterval(loadResults, 3000);

function fmtTotal(ms) {
  if (!(ms > 0)) return '';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

$('resultsDiscord').onclick = async () => {
  if (!confirm('Post these results to the Discord channel?')) return;
  const res = await fetch('/api/rc/results-discord', { method: 'POST' });
  const data = await res.json();
  toast(res.ok ? 'Results posted to Discord' : data.error, res.ok);
};

// ------------------------------------------------------------------ settings

let formDirty = false;
let hotkeys = {};
const HOTKEY_ACTIONS = [['fcy', 'Full course yellow (again: ending, then green)'], ['vsc', 'Virtual safety car (again: ending, then green)'], ['sc', 'Safety car (again: in this lap)'], ['green', 'Green flag'], ['stamp', 'Stamp the camera car as an incident'], ['live', 'Back to live from a replay']];

const form = $('settingsForm');
form.addEventListener('input', () => { formDirty = true; setStatus('dirty', 'Unsaved changes'); });

function field(name) { return form.elements.namedItem(name); }
function get(obj, path) { return path.split('.').reduce((o, k) => (o ? o[k] : undefined), obj); }

function fillSettings() {
  if (!settings) return;
  const map = { 'tl.auto': 'trackLimits.auto', 'tl.warnAt': 'trackLimits.warnAt', 'tl.penaltyEvery': 'trackLimits.penaltyEvery', 'tl.penaltySeconds': 'trackLimits.penaltySeconds' };
  for (const input of form.elements) {
    if (!input.name) continue;
    const v = get(settings, map[input.name] || input.name);
    if (input.name === 'hiddenNames') input.value = (settings.hiddenNames || []).join('\n');
    else if (input.type === 'checkbox') input.checked = !!v;
    else if (input.type === 'password') input.value = '';
    else if (v !== undefined) input.value = v;
  }
  $('webhookState').textContent = settings.discord.webhookSet ? 'A webhook is saved. Leave the box empty to keep it.' : 'No webhook saved.';
  $('obsPassState').textContent = settings.obs.passwordSet ? 'A password is saved. Leave the box empty to keep it.' : '';
  hotkeys = structuredClone(settings.hotkeys || {});
  drawHotkeys();
  fetch('/api/rc/csp-snippet').then((r) => r.text()).then((t) => { $('snippet').textContent = t; });
  $('voiceHint').textContent = settings.relay.url ? 'Hold the button and speak. Drivers hear it on their PC.' : 'Voice needs the eGT3 relay: set its address under Settings > Driver script setup.';
  $('pttBtn').disabled = !settings.relay.url;
}

function drawHotkeys() {
  $('hotkeys').replaceChildren(...HOTKEY_ACTIONS.flatMap(([action, text]) => {
    const b = el('button', '', keyName(hotkeys[action]) || 'none');
    b.type = 'button';
    b.onclick = () => {
      b.classList.add('capturing');
      b.textContent = 'press a key...';
      const onKey = (e) => {
        e.preventDefault();
        if (['Control', 'Shift', 'Alt'].includes(e.key)) return;
        removeEventListener('keydown', onKey, true);
        hotkeys[action] = e.key === 'Escape' ? {} : { key: e.keyCode, ctrl: e.ctrlKey, shift: e.shiftKey };
        formDirty = true;
        setStatus('dirty', 'Unsaved changes');
        drawHotkeys();
      };
      addEventListener('keydown', onKey, true);
    };
    return [el('span', '', text), b];
  }));
}

function setStatus(kind, text) {
  $('saveStatus').className = `status ${kind}`;
  $('saveStatus').textContent = text;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = (n) => field(n).value;
  const n = (k) => Number(v(k));
  const c = (k) => field(k).checked;
  const body = {
    stewardName: v('stewardName'), hiddenNames: v('hiddenNames').split('\n').map((x) => x.trim()).filter(Boolean), sound: c('sound'),
    dtLaps: n('dtLaps'), sgSeconds: n('sgSeconds'), convertDT: n('convertDT'), convertSG: n('convertSG'),
    fcySpeed: n('fcySpeed'), vscSpeed: n('vscSpeed'), scSpeed: n('scSpeed'), contactMinKmh: n('contactMinKmh'), wallMinKmh: n('wallMinKmh'),
    trackLimits: { auto: c('tl.auto'), warnAt: n('tl.warnAt'), penaltyEvery: n('tl.penaltyEvery'), penaltySeconds: n('tl.penaltySeconds') },
    discord: { webhook: v('discord.webhook'), postPenalties: c('discord.postPenalties'), postDecisions: c('discord.postDecisions'), postClips: c('discord.postClips'), postResults: c('discord.postResults') },
    obs: { host: v('obs.host'), port: n('obs.port'), password: v('obs.password'), preroll: n('obs.preroll'), after: n('obs.after'), cam: v('obs.cam'), clean: c('obs.clean') },
    scriptUrl: v('scriptUrl'), soundsUrl: v('soundsUrl'), relay: { url: v('relay.url'), key: v('relay.key') },
    hotkeys,
  };
  try {
    const res = await fetch('/api/rc/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    settings = data;
    formDirty = false;
    fillSettings();
    drawControls();
    setStatus('ok', 'Saved');
  } catch (err) {
    setStatus('err', `Not saved: ${err.message}`);
  }
});

async function post(url, okText) {
  try {
    const res = await fetch(url, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    toast(typeof okText === 'function' ? okText(data) : okText, true);
  } catch (err) {
    toast(err.message);
  }
}
$('discordTest').onclick = () => (formDirty ? toast('Save settings first') : post('/api/rc/discord-test', 'Test message sent to Discord'));
$('obsTest').onclick = () => (formDirty ? toast('Save settings first') : post('/api/rc/obs-test', (d) => `Connected to OBS ${d.obs} (WebSocket ${d.websocket})`));
$('copySnippet').onclick = () => navigator.clipboard.writeText($('snippet').textContent).then(() => toast('Copied', true));

// ------------------------------------------------------------------ toast

let toastTimer = null;
function toast(text, ok = false) {
  const t = $('toast');
  t.textContent = text;
  t.className = `toast show${ok ? ' ok' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, ok ? 3000 : 7000);
}

addEventListener('beforeunload', (e) => { if (formDirty) e.preventDefault(); });
