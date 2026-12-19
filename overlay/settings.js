import { connectFeed, el, setText } from './feed.js';

const $ = (id) => document.getElementById(id);
const SEGMENT_LABEL = { fastest: 'Fastest lap', overtake: 'Overtakes', pit: 'Pit stops', battle: 'Battles', results: 'Results board', winner: 'Race winner' };

let cfg = null;
let segments = Object.keys(SEGMENT_LABEL);
let dirty = false;

// tower size is live director state, not part of the sponsor file, so it goes straight over the feed
const SIZES = [[90, 'S'], [100, 'M'], [115, 'L'], [130, 'XL'], [145, 'XXL']];
let towerSize = 100;
const feed = connectFeed((m) => {
  if (m.type === 'telemetry') drawTelemetry(m);
  if ((m.type === 'hello' || m.type === 'ui') && m.ui) { towerSize = Number(m.ui.towerSize) || 100; drawSizes(); }
}, (up) => {
  if (up) return;
  $('rec').disabled = true;
  $('recText').textContent = 'Not connected to the eGT3 server';
});

function drawTelemetry(m) {
  $('rec').disabled = false;
  $('rec').classList.toggle('on', m.on);
  setText($('rec'), m.on ? 'STOP RECORDING' : 'RECORD ALL DRIVERS');
  $('rec').onclick = () => feed.send({ type: 'tel-ask', on: !m.on });
  setText($('recText'), m.error ? `Problem: ${m.error}` : !m.on ? 'Not recording' : m.receiving ? `${m.cars} cars, ${m.laps} laps saved this session` : 'On, waiting for cars');
}

function drawSizes() {
  $('towerSizes').replaceChildren(...SIZES.map(([pct, label]) => {
    const b = el('button', towerSize === pct ? 'primary' : '', `${label} · ${pct}%`);
    b.onclick = () => { towerSize = pct; drawSizes(); feed.send({ type: 'ui', patch: { towerSize: pct } }); };
    return b;
  }));
}
drawSizes();

// ------------------------------------------------------------------ load / save

async function load() {
  const res = await fetch('/api/sponsors');
  const data = await res.json();
  segments = data.segments || segments;
  cfg = { rotateSeconds: data.rotateSeconds, showTitle: data.showTitle, showPartners: data.showPartners, showSegments: data.showSegments, sponsors: data.sponsors };
  drawGlobals();
  drawList();
  setDirty(false);
}

async function save() {
  $('saveBtn').disabled = true;
  try {
    const res = await fetch('/api/sponsors', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cfg) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    cfg = { ...cfg, ...data };
    drawList();
    setDirty(false);
    status($('saveStatus'), 'ok', 'Saved · live on overlay and in-game HUD');
  } catch (err) {
    status($('saveStatus'), 'err', `Not saved: ${err.message}`);
  } finally {
    $('saveBtn').disabled = false;
  }
}

function setDirty(d) {
  dirty = d;
  if (d) status($('saveStatus'), 'dirty', 'Unsaved changes');
}

function status(node, kind, text) {
  node.className = `status ${kind}`;
  node.textContent = text;
}

addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault(); });

// ------------------------------------------------------------------ global options

function drawGlobals() {
  for (const k of ['showTitle', 'showPartners', 'showSegments']) {
    $(k).checked = cfg[k];
    $(k).onchange = () => { cfg[k] = $(k).checked; setDirty(true); };
  }
  $('rotateSeconds').value = cfg.rotateSeconds;
  $('rotateSeconds').onchange = () => { cfg.rotateSeconds = Number($('rotateSeconds').value) || 12; setDirty(true); };
}

// ------------------------------------------------------------------ sponsor list

function drawList() {
  const list = $('list');
  if (!cfg.sponsors.length) {
    list.replaceChildren(el('div', 'empty', 'No sponsors yet. Add one above.'));
  } else {
    list.replaceChildren(...cfg.sponsors.map((s, k) => sponsorRow(s, k)));
  }
  const titles = cfg.sponsors.filter((s) => s.enabled && s.tier === 'title');
  $('titleWarn').textContent = titles.length > 1
    ? `${titles.length} title sponsors are enabled: only the first one (${titles[0].name}) shows in the header. Move the one you want to the top.`
    : '';
}

function sponsorRow(s, k) {
  const row = el('div', `sponsor${s.enabled ? '' : ' off'}`);
  const change = () => { setDirty(true); drawList(); };

  // preview, on the tile it will actually get
  const preview = el('div', 'preview');
  const tile = el('div', `tile ${s.tile}`);
  const img = el('img');
  img.src = `/sponsor-logos/${s.logo}`;
  img.alt = s.name;
  tile.append(img);
  const tileSel = select([['dark', 'Dark tile'], ['light', 'Light tile (for dark logos)']], s.tile, (v) => { s.tile = v; change(); });
  preview.append(tile, tileSel);

  // fields
  const fields = el('div', 'fields');
  const name = el('input');
  name.type = 'text';
  name.maxLength = 60;
  name.value = s.name;
  name.oninput = () => { s.name = name.value; setDirty(true); };
  const tier = select([['title', 'Title sponsor (header)'], ['partner', 'Partner (tower rotation)']], s.tier, (v) => { s.tier = v; change(); });
  const enabled = checkbox('Enabled', s.enabled, (v) => { s.enabled = v; change(); });
  const top = el('div', 'row');
  top.append(name, tier, enabled);
  const segs = el('div', 'segs');
  segs.append(el('span', '', 'Presents: '));
  for (const g of segments) {
    segs.append(checkbox(SEGMENT_LABEL[g] || g, s.segments.includes(g), (v) => {
      s.segments = v ? [...s.segments, g] : s.segments.filter((x) => x !== g);
      setDirty(true);
    }));
  }
  fields.append(top, segs);

  // order + delete
  const side = el('div', 'side');
  side.append(el('span', `tier ${s.tier}`, s.tier === 'title' ? 'TITLE' : 'PARTNER'));
  const up = el('button', '', '▲ UP');
  up.disabled = k === 0;
  up.onclick = () => { move(k, -1); };
  const down = el('button', '', '▼ DOWN');
  down.disabled = k === cfg.sponsors.length - 1;
  down.onclick = () => { move(k, 1); };
  const del = el('button', 'danger', 'REMOVE');
  del.onclick = () => {
    if (!confirm(`Remove ${s.name}? This takes effect when you save.`)) return;
    cfg.sponsors.splice(k, 1);
    change();
  };
  side.append(up, down, del);

  row.append(preview, fields, side);
  return row;
}

function move(k, d) {
  const j = k + d;
  [cfg.sponsors[k], cfg.sponsors[j]] = [cfg.sponsors[j], cfg.sponsors[k]];
  setDirty(true);
  drawList();
}

function select(options, value, onChange) {
  const s = el('select');
  for (const [v, label] of options) {
    const o = el('option', '', label);
    o.value = v;
    s.append(o);
  }
  s.value = value;
  s.onchange = () => onChange(s.value);
  return s;
}

function checkbox(label, checked, onChange) {
  const l = el('label', 'chk');
  const c = el('input');
  c.type = 'checkbox';
  c.checked = checked;
  c.onchange = () => onChange(c.checked);
  l.append(c, document.createTextNode(label));
  return l;
}

// ------------------------------------------------------------------ add sponsor

$('addBtn').onclick = async () => {
  const file = $('newLogo').files[0];
  const name = $('newName').value.trim();
  if (!name) return status($('addStatus'), 'err', 'Give the sponsor a name');
  if (!file) return status($('addStatus'), 'err', 'Choose a logo file');
  if (file.size > 5 * 1024 * 1024) return status($('addStatus'), 'err', 'Logo is over 5 MB');
  $('addBtn').disabled = true;
  status($('addStatus'), 'dirty', 'Uploading...');
  try {
    const res = await fetch('/api/sponsors/logo', { method: 'POST', headers: { 'content-type': file.type }, body: file });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    const id = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');
    cfg.sponsors.push({ id, name, tier: $('newTier').value, logo: data.logo, tile: 'dark', enabled: true, segments: [] });
    $('newName').value = '';
    $('newLogo').value = '';
    drawList();
    await save(); // adding is saved straight away so the uploaded logo is never orphaned
    status($('addStatus'), 'ok', `${name} added`);
  } catch (err) {
    status($('addStatus'), 'err', err.message);
  } finally {
    $('addBtn').disabled = false;
  }
};

$('saveBtn').onclick = save;
$('breakBtn').onclick = () => feed.send({ type: 'trigger', what: 'sponsors' });

load().catch((err) => status($('saveStatus'), 'err', `Could not load sponsors: ${err.message}`));
