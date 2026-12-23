// eGT3 broadcast + race control hub.
//   ws://host:9750/bridge  <- the EGT3-Broadcast Lua app in AC (or demo.js)
//   ws://host:9750/feed    <- overlay pages, the director panel, the steward panel (?role=steward)
//   http://host:9750/          OBS overlay (1920x1080 browser source)
//   http://host:9750/director  director panel
//   http://host:9750/steward   race control (stewards)
//   http://host:9750/telemetry telemetry of every car (/feed?role=telemetry adds the live values)
//   http://host:9750/settings  sponsors, tower size, telemetry switch
// With --lmu <egt3-lmu-reader.exe> it reads Le Mans Ultimate itself (lmusource.js) and no app in the game is needed.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { RaceState } from './timing.js';
import { CameraDirector, DEFAULT_AUTO_SHOTS, cleanCamSettings, parseShot } from './cameras.js';
import { SponsorStore, SEGMENTS, TIERS, MAX_LOGO_BYTES } from './sponsors.js';
import { createRaceControl } from './rcserver.js';
import { Telemetry } from './telemetry.js';
import { ReplayOrder } from './replay.js';
import { sameSite } from './origin.js';
import { startLmu } from './lmusource.js';

// ------------------------------------------------------------------ config: CLI args > env > defaults
// The AC app starts the packaged exe as:
//   egt3-server.exe --port 9750 --host 127.0.0.1 --data "<Documents>/Assetto Corsa/egt3-broadcast" --overlay "<app>/overlay"

function arg(name) {
  const k = process.argv.indexOf(`--${name}`);
  return k > 0 ? process.argv[k + 1] : undefined;
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXE_DIR = path.dirname(process.execPath);
const PORT = Number(arg('port') || process.env.EGT3_PORT || 9750);
const HOST = arg('host') || process.env.EGT3_HOST || '0.0.0.0';
const ROOT = path.resolve(
  arg('overlay') || process.env.EGT3_OVERLAY ||
  [path.join(HERE, '..', 'overlay'), path.join(EXE_DIR, '..', 'overlay')].find((p) => fs.existsSync(path.join(p, 'index.html'))) ||
  path.join(HERE, '..', 'overlay'),
);
const DATA_DIR = path.resolve(arg('data') || process.env.EGT3_DATA || HERE);
const LOG_DIR = path.join(DATA_DIR, 'logs');
const UI_FILE = path.join(DATA_DIR, 'director.json');
const STATE_HZ = 10;

// ------------------------------------------------------------------ shared UI state (what the director controls)

const CAM_SETTINGS = new Set(['autoDirector', 'autoCamera', 'camPace', 'camShots', 'camIncidents', 'camKeys']); // checked by cleanCamSettings

const ui = {
  towerMode: 'auto',       // auto | interval | gap | best | last | pits
  towerSize: 100,          // timing tower (and header) size in %, 80-160
  towerClass: 'all',       // all | a class name: which class the tower and results show (races with several classes)
  tower: true,
  map: true,
  driverCard: true,
  battles: true,
  toasts: true,
  results: false,          // fullscreen results board
  autoDirector: false,     // automatic driver
  autoCamera: false,       // automatic camera angle
  camPace: 'normal',       // calm | normal | fast
  camShots: DEFAULT_AUTO_SHOTS, // cameras the automatic camera may use
  camIncidents: true,      // the automatic driver cuts to incidents
  camKeys: false,          // numeric keypad in AC switches cameras
  telemetry: false,        // record telemetry of every car, until switched off
  pinnedCar: null,         // car index shown on the driver card, null = follow focused car
};

// Director choices survive AC restarts (the packaged server lives and dies with AC).
fs.mkdirSync(LOG_DIR, { recursive: true });
try {
  const saved = JSON.parse(fs.readFileSync(UI_FILE, 'utf8'));
  for (const k of Object.keys(ui)) if (k in saved && !CAM_SETTINGS.has(k) && k !== 'pinnedCar' && k !== 'results' && k !== 'towerClass') ui[k] = saved[k];
  Object.assign(ui, cleanCamSettings(saved));
  ui.telemetry = ui.telemetry === true;
} catch { /* first run */ }
function saveUi() {
  fs.writeFile(UI_FILE, JSON.stringify(ui, null, 2), () => {});
}

const sponsors = new SponsorStore(DATA_DIR);

// ------------------------------------------------------------------ clients

const feeds = new Set();
let bridge = null;
let bridgeSeen = 0;

function sendTo(sock, obj) {
  if (sock.readyState === 1) sock.send(JSON.stringify(obj));
}
function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const s of feeds) if (s.readyState === 1) s.send(data);
}
function broadcastStewards(obj) {
  const data = JSON.stringify(obj);
  for (const s of feeds) if (s.role === 'steward' && s.readyState === 1) s.send(data);
}
function toBridge(obj) {
  if (bridge) sendTo(bridge, obj);
}

// ------------------------------------------------------------------ event log (one JSONL file per day)

function logEvent(ev) {
  const day = new Date().toISOString().slice(0, 10);
  fs.appendFile(path.join(LOG_DIR, `${day}-events.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...ev }) + '\n', () => {});
}

// ------------------------------------------------------------------ timing

const race = new RaceState((type, payload) => {
  if (type === 'track') { broadcast(payload); telemetry.setTrack(payload); }
  if (type === 'event') {
    if (payload.kind === 'session') telemetry.endSession();
    logEvent(payload);
    broadcast({ type: 'event', ...payload });
    director.onEvent(payload);
    rcs.onRaceEvent(payload);
  }
});

const replayOrder = new ReplayOrder(path.dirname(DATA_DIR)); // DATA_DIR is inside Documents/Assetto Corsa

/** A frame from AC. While a replay file plays, its laps and positions are put right first (replay.js). */
function liveFrame(msg) {
  const file = msg.session.replay && (race.fromReplay || race.sessionKey === null);
  if (!file && replayOrder.state !== 'idle') replayOrder.reset();
  const shown = file ? replayOrder.fix(msg) : msg;
  if (!shown || !race.ingestLive(shown)) return;
  rcs.onLive(file ? { ...shown, t: msg.t } : shown);
  telemetry.onLive(shown);
}

// ------------------------------------------------------------------ telemetry of every car (telemetry.js)

const telemetry = new Telemetry({ dir: path.join(DATA_DIR, 'telemetry'), label: (i) => race.label(i) });
telemetry.setOn(ui.telemetry);
let telemetrySent = '';

/** Tells the AC app and the pages when anything about the recording changed. */
function sendTelemetryStatus() {
  const st = telemetry.status();
  const data = JSON.stringify(st);
  if (data === telemetrySent) return;
  telemetrySent = data;
  broadcast(st);
  toBridge({ type: 'tel', on: st.on, laps: st.laps, cars: st.cars, error: st.error });
}

function telemetryMessage(msg) {
  if (msg.type === 'tel-data') { telemetry.onSamples(msg); return true; }
  if (msg.type !== 'tel-ask') return false;
  if (typeof msg.on === 'boolean') patchUi({ telemetry: msg.on }, typeof msg.error === 'string' ? msg.error : '');
  return true;
}

// ------------------------------------------------------------------ race control

const rcs = createRaceControl({
  race,
  dataDir: DATA_DIR,
  overlayDir: ROOT,
  toBridge,
  // race control's messages, replays and clips go through the AC app; Le Mans Ultimate has no way in for them
  bridgeUp: () => !!bridge && bridge.game !== 'lmu',
  offline: () => (bridge?.game === 'lmu' ? 'Le Mans Ultimate has no way to do this from outside the game' : 'AC is not connected'),
  broadcast,
  broadcastStewards,
  logEvent,
  onIncident: (inc) => director.onIncident(inc),
});

// ------------------------------------------------------------------ cameras: by hand or automatic (cameras.js)

const director = new CameraDirector({ ui, send: (o) => toBridge({ type: 'shot', ...o }) });
let camConfigSent = '';

/** A camera request from a panel or from the AC app (its window and keys). Returns true if it was one. */
function cameraRequest(msg) {
  if (msg.type === 'focus') { if (race.cars.has(msg.car)) director.manualCar(msg.car); return true; }
  if (msg.type === 'camera') { const shot = parseShot(msg.shot ?? msg.mode); if (shot) director.manualShot(shot); return true; }
  if (msg.type !== 'cam-ask') return false;
  const shot = parseShot(msg.shot);
  if (shot) director.manualShot(shot);
  if (msg.step === 1 || msg.step === -1) director.step(race.snapshot(), msg.step);
  if (msg.leader && race.rows[0]) director.manualCar(race.rows[0].i);
  if (msg.resume) director.resume();
  const patch = {};
  if (msg.auto === 'toggle') patch.autoDirector = patch.autoCamera = !(ui.autoDirector || ui.autoCamera);
  if (typeof msg.autoCar === 'boolean') patch.autoDirector = msg.autoCar;
  if (typeof msg.autoShot === 'boolean') patch.autoCamera = msg.autoShot;
  if (typeof msg.keys === 'boolean') patch.camKeys = msg.keys;
  if (Object.keys(patch).length) patchUi(patch);
  return true;
}

function patchUi(patch, telemetryError = '') {
  const cam = cleanCamSettings(patch);
  for (const [k, v] of Object.entries(patch)) if (k in ui && !CAM_SETTINGS.has(k) && k !== 'telemetry') ui[k] = v;
  if (typeof patch.telemetry === 'boolean') {
    ui.telemetry = patch.telemetry;
    telemetry.setOn(ui.telemetry, telemetryError);
    sendTelemetryStatus();
  }
  const turnedOn = (cam.autoDirector && !ui.autoDirector) || (cam.autoCamera && !ui.autoCamera);
  Object.assign(ui, cam);
  if (turnedOn) director.resume();
  broadcast({ type: 'ui', ui });
  saveUi();
}

/** The AC app's camera window shows the same switches as the director panel. */
function sendCamConfig(cam) {
  const text = cam.driver ? `On air: ${cam.driver}, ${cam.label || 'other camera'}${cam.reason ? ` (${cam.reason})` : ''}` : '';
  const msg = { type: 'cam-config', auto: ui.autoDirector, autoCam: ui.autoCamera, keys: ui.camKeys, hold: cam.hold > 0, now: text };
  const data = JSON.stringify(msg);
  if (data === camConfigSent) return;
  camConfigSent = data;
  toBridge(msg);
}

// ------------------------------------------------------------------ HTTP

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// Read a request body with a hard size cap, so a stray huge upload can't fill memory.
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error(`Too large (max ${Math.round(limit / 1048576)} MB)`), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function sponsorApi(req, res, url) {
  try {
    if (url === '/api/sponsors' && req.method === 'GET') return json(res, 200, { ...sponsors.get(), segments: SEGMENTS, tiers: TIERS });
    if (url === '/api/sponsors' && req.method === 'POST') {
      const body = await readBody(req, 256 * 1024);
      const saved = sponsors.save(JSON.parse(body.toString('utf8')));
      broadcast({ type: 'sponsors', sponsors: saved });
      return json(res, 200, saved);
    }
    if (url === '/api/sponsors/logo' && req.method === 'POST') {
      const body = await readBody(req, MAX_LOGO_BYTES);
      return json(res, 200, { logo: sponsors.saveLogo(req.headers['content-type'], body) });
    }
    return json(res, 404, { error: 'not found' });
  } catch (err) {
    return json(res, err.code === 413 ? 413 : 400, { error: err.message });
  }
}

const httpServer = http.createServer((req, res) => {
  let url;
  try { url = decodeURIComponent((req.url || '/').split('?')[0]); } catch { res.writeHead(400); res.end('bad address'); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameSite(req)) { json(res, 403, { error: 'not from this page' }); return; }
  if (url === '/') url = '/index.html';
  if (url === '/director') url = '/director.html';
  if (url === '/settings') url = '/settings.html';
  if (url === '/steward') url = '/steward.html';
  if (url === '/telemetry') url = '/telemetry.html';
  if (url === '/driver/egt3-race-control.lua') {
    if (!rcs.driverFile) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    fs.createReadStream(rcs.driverFile).pipe(res);
    return;
  }
  if (url.startsWith('/api/rc/')) { rcs.api(req, res, url, { json, readBody }); return; }
  if (url.startsWith('/api/telemetry/')) {
    telemetry.api(req, res, url, { json }).catch((err) => json(res, 500, { error: err.message }));
    return;
  }
  if (url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, app: 'egt3-broadcast', raceControl: true, bridge: !!bridge, lastFrameMsAgo: bridgeSeen ? Date.now() - bridgeSeen : null, feeds: feeds.size }));
    return;
  }
  if (url.startsWith('/api/')) { sponsorApi(req, res, url); return; }
  if (url.startsWith('/sponsor-logos/')) {
    const file = sponsors.logoPath(url.slice('/sponsor-logos/'.length));
    if (!file) { res.writeHead(404); res.end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)], 'cache-control': 'max-age=3600' });
      res.end(data);
    });
    return;
  }
  const file = path.resolve(ROOT, '.' + url);
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
});

// ------------------------------------------------------------------ WebSockets

const wss = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (req, socket, head) => {
  const p = (req.url || '').split('?')[0];
  if (p !== '/bridge' && p !== '/feed') { socket.destroy(); return; }
  if (!sameSite(req)) {
    console.log(`[feed] refused a connection from ${String(req.headers.origin).slice(0, 80)}`);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const role = new URLSearchParams((req.url || '').split('?')[1] || '').get('role');
  wss.handleUpgrade(req, socket, head, (ws) => (p === '/bridge' ? onBridge(ws) : onFeed(ws, role === 'steward' || role === 'telemetry' ? role : 'viewer')));
});

function openBridge(ws) {
  if (bridge) bridge.close(4000, 'replaced by a newer bridge');
  bridge = ws;
  console.log('[bridge] connected');
  sendTo(ws, { type: 'hello', role: 'bridge' });
  broadcast({ type: 'bridge', connected: true });
  rcs.onBridgeConnected();
  camConfigSent = '';
  telemetrySent = '';

}

function bridgeMessage(msg) {
  bridgeSeen = Date.now();
  try {
    if (telemetryMessage(msg) || rcs.onBridgeMessage(msg) || cameraRequest(msg)) return;
    if (msg.type === 'live') liveFrame(msg);
    else if (msg.type === 'meta') race.ingestMeta(msg);
    else if (msg.type === 'track') race.ingestTrack(msg);
  } catch (err) {
    console.error('[timing] frame failed:', err);
  }
}

function closeBridge(ws) {
  if (bridge !== ws) return;
  bridge = null;
  console.log('[bridge] disconnected');
  broadcast({ type: 'bridge', connected: false });
}

function onBridge(ws) {
  openBridge(ws);
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    bridgeMessage(msg);
  });
  ws.on('close', () => closeBridge(ws));
  ws.on('error', (err) => console.error('[bridge] error', err.message));
}

function onFeed(ws, role) {
  ws.role = role;
  feeds.add(ws);
  sendTo(ws, { type: 'hello', role: 'feed', ui, bridge: !!bridge, sponsors: sponsors.get() });
  sendTo(ws, telemetry.status());
  if (race.track) sendTo(ws, race.track);
  const snap = race.snapshot();
  if (snap) sendTo(ws, snap);
  if (role === 'steward') rcs.onStewardConnected((o) => sendTo(ws, o));

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (role === 'steward' && rcs.onFeedMessage(ws, msg, (o) => sendTo(ws, o))) return;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'tel-ask') { telemetryMessage(msg); return; }
    if (cameraRequest(msg)) return;
    if (msg.type === 'ui' && msg.patch && typeof msg.patch === 'object') {
      patchUi(msg.patch);
    } else if (msg.type === 'trigger' && typeof msg.what === 'string') {
      broadcast({ type: 'event', kind: 'director', what: msg.what, car: Number.isInteger(msg.car) ? race.label(msg.car) : null });
    } else if (msg.type === 'resync') toBridge({ type: 'resync' });
  });
  ws.on('close', () => feeds.delete(ws));
  ws.on('error', () => feeds.delete(ws));
}

// ------------------------------------------------------------------ state pump

setInterval(() => {
  sendTelemetryStatus();
  if (telemetry.on) {
    const viewers = [...feeds].filter((s) => s.role === 'telemetry');
    if (viewers.length) { const live = { type: 'tel-live', cars: telemetry.live() }; for (const s of viewers) sendTo(s, live); }
  }
  const snap = race.snapshot();
  if (!snap) return;
  snap.bridge = { connected: !!bridge, ageMs: bridgeSeen ? Date.now() - bridgeSeen : null };
  snap.rc = rcs.publicFlag();
  try {
    director.tick(snap);
  } catch (err) {
    console.error('[cameras] tick failed:', err);
  }
  snap.cam = director.status(snap);
  broadcast(snap);
  sendCamConfig(snap.cam);
}, 1000 / STATE_HZ);

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // Another eGT3 server (or something else) already owns the port. The AC app checks /health and reuses it.
    console.error(`Port ${PORT} is already in use; is another eGT3 server running?`);
    process.exit(2);
  }
  throw err;
});

// Windows lets two processes share a port when they bind different addresses (127.0.0.1 vs 0.0.0.0),
// so EADDRINUSE alone can't be trusted: ask the port first whether an eGT3 server already lives there.
function alreadyRunning() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/health', timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve(body.includes('egt3-broadcast')));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}
// (a promise chain, not top-level await: the packaged exe is a CommonJS bundle)
alreadyRunning().then((running) => {
  if (running) {
    console.error(`An eGT3 server is already running on port ${PORT}; using that one.`);
    process.exit(2);
  }
  httpServer.listen(PORT, HOST, () => {
    if (arg('lmu')) {
      startLmu({
        ...(arg('lmu') === 'demo' // a pretend game: lmu-demo.js [speed] [seconds already raced]
          ? { readerExe: process.execPath, readerArgs: [path.join(HERE, 'lmu-demo.js'), ...(arg('demo') || '1').split(',')] }
          : { readerExe: path.resolve(arg('lmu')), readerArgs: arg('lmu-map') ? ['--map', arg('lmu-map')] : [] }),
        dataDir: DATA_DIR, webPort: Number(arg('lmu-port')) || 6397,
        hub: { open: openBridge, close: closeBridge, message: (m) => { if (bridge?.game === 'lmu') bridgeMessage(m); } },
      });
    }
    console.log(`eGT3 broadcast server on http://127.0.0.1:${PORT}  (overlay files: ${ROOT}, data: ${DATA_DIR})`);
    console.log(`  overlay   http://127.0.0.1:${PORT}/            (OBS browser source, 1920x1080)`);
    console.log(`  director  http://127.0.0.1:${PORT}/director`);
    console.log(`  stewards  http://127.0.0.1:${PORT}/steward`);
    console.log(`  telemetry http://127.0.0.1:${PORT}/telemetry`);
    console.log(`  bridge    ws://127.0.0.1:${PORT}/bridge`);
  });
});
