// Wires race control into the eGT3 hub: AC app messages, steward panel, settings, session files,
// OBS incident clips and Discord posts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RaceControl, DEFAULTS, mergeSettings, penaltyText, describe, FLAG_TEXT } from './racecontrol.js';
import { ObsClient } from './obs.js';
import { Discord, validWebhook, penaltyEmbed, decisionEmbed, resultsEmbed } from './discord.js';

const EXTRA_DEFAULTS = {
  discord: { webhook: '', postPenalties: true, postDecisions: false, postResults: true, postClips: true },
  obs: { host: '127.0.0.1', port: 4455, password: '', preroll: 6, after: 6, clean: true, cam: 'chase' },
  relay: { url: '', key: '' },
  scriptUrl: '',     // where the driver script is hosted, for the CSP extra options snippet
  soundsUrl: '',
  hotkeys: {
    fcy: { key: 112, ctrl: true }, vsc: { key: 113, ctrl: true }, sc: { key: 114, ctrl: true },
    green: { key: 115, ctrl: true }, stamp: { key: 116, ctrl: true }, live: { key: 117, ctrl: true },
  },
  sound: true,       // beep in the steward panel for new incidents
};

const SECRET = [['discord', 'webhook'], ['obs', 'password'], ['relay', 'key']];

export function createRaceControl({ race, dataDir, overlayDir, toBridge, bridgeUp, offline = () => 'AC is not connected', broadcast, broadcastStewards, logEvent, onIncident = () => {} }) {
  const SETTINGS_FILE = path.join(dataDir, 'racecontrol-settings.json');
  const SESSION_DIR = path.join(dataDir, 'racecontrol');
  fs.mkdirSync(SESSION_DIR, { recursive: true });

  // ------------------------------------------------------------------ settings

  let settings = mergeSettings({ ...DEFAULTS, ...EXTRA_DEFAULTS }, {});
  try { settings = mergeSettings({ ...DEFAULTS, ...EXTRA_DEFAULTS }, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))); } catch { /* first run */ }

  function publicSettings() {
    const out = structuredClone(settings);
    for (const [a, b] of SECRET) {
      out[a][`${b}Set`] = !!settings[a][b];
      out[a][b] = '';
    }
    return out;
  }

  function saveSettings(patch) {
    const next = mergeSettings({ ...DEFAULTS, ...EXTRA_DEFAULTS }, { ...settings, ...sanitize(patch) });
    // secrets: an empty field keeps the stored value, unless explicitly cleared
    for (const [a, b] of SECRET) {
      const v = patch?.[a]?.[b];
      next[a][b] = patch?.[a]?.[`${b}Clear`] ? '' : (typeof v === 'string' && v.trim() ? v.trim() : settings[a][b]);
    }
    if (next.discord.webhook && !validWebhook(next.discord.webhook)) throw new Error('That is not a Discord webhook URL');
    settings = next;
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
    for (const k of Object.keys(DEFAULTS)) rc.settings[k] = structuredClone(settings[k]);
    sendConfig();
    changed();
    return publicSettings();
  }

  // ------------------------------------------------------------------ engine

  const rc = new RaceControl({
    race,
    settings,
    send: (op) => (bridgeUp() ? (toBridge({ type: 'net-send', ...op }), true) : false),
    sendFlag: (st) => (bridgeUp() ? (toBridge({ type: 'flag-send', ...st }), true) : false),
    emit: (type, payload) => {
      if (type === 'changed') return changed();
      if (type === 'incident') {
        logEvent({ kind: 'rc-incident', incident: payload.id, what: payload.kind, cars: payload.cars, speed: payload.speed });
        onIncident(payload);
        broadcastStewards({ type: 'rc-incident', incident: { ...payload, drivers: payload.cars.map((i) => race.label(i)) } });
      }
      if (type === 'penalty') onPenalty(payload);
      if (type === 'decision') onDecision(payload);
      if (type === 'flag') {
        logEvent({ kind: 'rc-flag', state: payload.state, speed: payload.speed, by: payload.by });
        broadcast({ type: 'rc-event', kind: 'flag', flag: payload, text: FLAG_TEXT[payload.state] });
      }
      if (type === 'message') broadcast({ type: 'rc-event', kind: 'message', message: payload });
      if (type === 'log') return;
    },
  });
  rc.settings = mergeSettings(DEFAULTS, settings);

  let dirty = false;
  let pushTimer = null;
  function changed() {
    dirty = true;
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      broadcastStewards(snapshot());
    }, 150);
  }

  function snapshot() {
    return { ...rc.snapshot(), bridge: bridgeInfo, obs: { status: obs.status, error: obs.error, clip: clipJob ? clipJob.incident : null }, discordError: discord.lastError };
  }

  // ------------------------------------------------------------------ session files (survive an AC crash mid-race)

  let sessionKey = null;
  let sessionFile = null;

  function onLive(msg) {
    const s = msg.session;
    const key = [race.server, race.track?.id, race.track?.layout, s.index, s.kind].join('|');
    if (key !== sessionKey) {
      if (sessionKey !== null) save();
      sessionKey = key;
      rc.newSession({ index: s.index, kind: s.kind, server: race.server, track: race.track?.name || '' });
      const day = new Date().toISOString().slice(0, 10);
      const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 10);
      sessionFile = path.join(SESSION_DIR, `${day}-${hash}.json`);
      try {
        const st = fs.statSync(sessionFile);
        if (Date.now() - st.mtimeMs < 6 * 3600 * 1000) {
          rc.restore(JSON.parse(fs.readFileSync(sessionFile, 'utf8')));
          rc.addLog({ kind: 'system', text: 'Race control state restored for this session', by: 'eGT3' });
        }
      } catch { /* new session */ }
      changed();
    }
    rc.ingestLive(msg);
  }

  function save() {
    if (!dirty || !sessionFile) return;
    dirty = false;
    fs.writeFile(sessionFile, JSON.stringify({ key: sessionKey, ...rc.toJSON() }), () => {});
  }
  setInterval(save, 3000).unref();

  // ------------------------------------------------------------------ AC app

  let bridgeInfo = { online: false, replayFrames: 0, replayActive: false, queue: 0, err: null, replay: 'live' };

  function sendConfig() {
    toBridge({ type: 'rc-config', name: settings.stewardName, hotkeys: settings.hotkeys });
  }

  function onBridgeMessage(msg) {
    switch (msg.type) {
      case 'incident':
        rc.addLocalReport({ kind: msg.kind, a: msg.a, b: msg.b, v1: msg.v1, v2: msg.v2, t: msg.t, text: msg.text });
        return true;
      case 'net':
        rc.ingestNet(msg);
        return true;
      case 'rc-id':
        rc.setIdentity({ mySid: msg.mySid, online: msg.online });
        Object.assign(bridgeInfo, { online: !!msg.online, direct: !!msg.direct, replayFrames: msg.replayFrames, replayActive: !!msg.replayActive, queue: msg.queue, err: msg.err || null });
        broadcastStewards({ type: 'rc-bridge', bridge: bridgeInfo });
        return true;
      case 'replay-status':
        bridgeInfo.replay = msg.status === 'live' ? 'live' : msg.status === 'unavailable' ? bridgeInfo.replay : 'replay';
        for (const w of replayWaiters) w(msg);
        broadcastStewards({ type: 'rc-replay', status: msg.status, error: msg.error || null });
        return true;
      case 'hotkey':
        hotkey(msg.action, msg.focus);
        return true;
      case 'chat-status':
        broadcastStewards({ type: 'rc-error', error: `Chat command not sent (wait a moment, or you're not online): ${msg.text}` });
        return true;
      default:
        return false;
    }
  }

  function hotkey(action, focus) {
    const toggle = (on, ending) => {
      const st = rc.flag.state;
      return st === on ? ending : st === ending ? 'green' : on;
    };
    try {
      if (action === 'fcy') rc.act({ action: 'flag', state: toggle('fcy', 'fcy-ending') });
      else if (action === 'vsc') rc.act({ action: 'flag', state: toggle('vsc', 'vsc-ending') });
      else if (action === 'sc') rc.act({ action: 'flag', state: rc.flag.state === 'sc' ? 'sc-in' : 'sc' });
      else if (action === 'green') rc.act({ action: 'flag', state: 'green' });
      else if (action === 'stamp' && Number.isInteger(focus)) rc.act({ action: 'stamp', car: focus, text: 'Hotkey stamp' });
      else if (action === 'live') toBridge({ type: 'live' });
    } catch (err) {
      broadcastStewards({ type: 'rc-error', error: err.message });
    }
  }

  // ------------------------------------------------------------------ replay and clips

  const replayWaiters = new Set();
  function waitReplay(job, want, ms) {
    return new Promise((resolve, reject) => {
      const fn = (m) => {
        if (m.job !== job) return;
        if (m.status === want) { done(); resolve(m); } else if (m.status === 'unavailable') { done(); reject(new Error(m.error || 'replay not available')); }
      };
      const t = setTimeout(() => { done(); reject(new Error('AC did not answer (is the eGT3 app running?)')); }, ms);
      const done = () => { clearTimeout(t); replayWaiters.delete(fn); };
      replayWaiters.add(fn);
    });
  }

  function watch({ incident, t, car, preroll }) {
    const inc = incident ? rc.reportOwner.get(incident) : null;
    if (incident && !inc) throw new Error('incident not found');
    if (!bridgeUp()) throw new Error(offline());
    toBridge({ type: 'replay', job: crypto.randomUUID(), t: inc ? inc.t : t, car: Number.isInteger(car) ? car : inc?.cars[0], preroll: preroll ?? settings.obs.preroll, cam: settings.obs.cam });
    if (inc && inc.status === 'new') rc.act({ action: 'decision', incident: inc.id, status: 'watching' });
  }

  const obs = new ObsClient();
  let clipJob = null;

  async function clip(incidentId) {
    const inc = rc.reportOwner.get(incidentId);
    if (!inc) throw new Error('incident not found');
    if (clipJob) throw new Error('a clip is already being recorded');
    if (!bridgeUp()) throw new Error(offline());
    clipJob = { incident: inc.id };
    changed();
    const o = settings.obs;
    const job = crypto.randomUUID();
    try {
      await obs.connect({ host: o.host, port: o.port, password: o.password });
      const rec = await obs.request('GetRecordStatus');
      if (rec.outputActive) throw new Error('OBS is already recording; stop it first');
      toBridge({ type: 'replay', job, t: inc.t, car: inc.cars[0], preroll: o.preroll, duration: o.preroll + o.after, clean: o.clean, cam: o.cam, exitAfter: true, waitGo: true });
      await waitReplay(job, 'ready', 8000);
      const started = obs.waitRecord('OBS_WEBSOCKET_OUTPUT_STARTED');
      await obs.request('StartRecord');
      await started;
      toBridge({ type: 'replay-go', job });
      try {
        await waitReplay(job, 'done', (o.preroll + o.after + 15) * 1000);
      } finally {
        const stopped = obs.waitRecord('OBS_WEBSOCKET_OUTPUT_STOPPED', 20000).catch(() => ({}));
        const res = await obs.request('StopRecord').catch(() => ({}));
        const d = await stopped;
        clipJob.file = res.outputPath || d.outputPath || null;
      }
      const file = clipJob.file;
      inc.clips = [...(inc.clips || []), { file, at: Date.now() }];
      rc.addLog({ kind: 'clip', text: `Clip of ${describe(inc, rc)} saved${file ? `: ${path.basename(file)}` : ''}`, by: settings.stewardName });
      if (file) {
        discord.post('postClips', { content: `**${describe(inc, rc)}** · ${inc.drivers?.map?.((d) => d.name).join(' vs ') || inc.cars.map((i) => race.label(i).name).join(' vs ')}`, file })
          .catch((err) => broadcastStewards({ type: 'rc-error', error: err.message }));
      }
      return { file };
    } catch (err) {
      toBridge({ type: 'live' });
      throw err;
    } finally {
      clipJob = null;
      changed();
    }
  }

  // ------------------------------------------------------------------ Discord

  const discord = new Discord(() => settings.discord);
  const sessionLabel = () => {
    const s = rc.lastLive?.session;
    const kind = { 1: 'Practice', 2: 'Qualifying', 3: 'Race' }[s?.kind] || 'Session';
    return `${kind}${race.track ? ` · ${race.track.name}` : ''}`;
  };
  const report = (p) => p.catch((err) => broadcastStewards({ type: 'rc-error', error: err.message }));

  function onPenalty(p) {
    logEvent({ kind: 'rc-penalty', id: p.id, car: p.car, type: p.type, seconds: p.seconds, status: p.status, reason: p.reason, by: p.by });
    broadcast({ type: 'rc-event', kind: 'penalty', penalty: { ...p, text: penaltyText(p) } });
    // only the steward who made the change posts it, so three stewards don't post it three times
    const mine = (p.updatedBySid ?? p.fromSid) === rc.mySid;
    if (mine) report(discord.post('postPenalties', { embeds: [penaltyEmbed(p, penaltyText(p), sessionLabel())] }));
  }

  function onDecision(inc) {
    logEvent({ kind: 'rc-decision', incident: inc.id, status: inc.status, by: inc.by });
    if (inc.bySid === rc.mySid && ['no-action', 'racing-incident'].includes(inc.status)) {
      report(discord.post('postDecisions', { embeds: [decisionEmbed(inc, describe(inc, rc), sessionLabel())] }));
    }
    broadcast({ type: 'rc-event', kind: 'decision', incident: { id: inc.id, status: inc.status, kind: inc.kind, drivers: inc.cars.map((i) => race.label(i)) } });
  }

  // ------------------------------------------------------------------ steward panel (WebSocket)

  function onFeedMessage(ws, msg, reply) {
    const run = async () => {
      switch (msg.type) {
        case 'rc': return rc.act(msg);
        case 'rc-watch': return watch(msg);
        case 'rc-live': return toBridge({ type: 'live' });
        case 'rc-clip': return clip(msg.incident);
        case 'rc-chat': {
          const text = String(msg.text || '').trim().slice(0, 200);
          if (!text) throw new Error('empty command');
          if (!bridgeUp()) throw new Error(offline());
          toBridge({ type: 'chat', text });
          rc.addLog({ kind: 'admin', text, by: settings.stewardName });
          return null;
        }
        default: return undefined;
      }
    };
    if (!['rc', 'rc-watch', 'rc-live', 'rc-clip', 'rc-chat'].includes(msg.type)) return false;
    run().then(
      (result) => reply({ type: 'rc-ok', req: msg.req ?? null, result: result && typeof result === 'object' ? { id: result.id ?? null, file: result.file ?? null } : null }),
      (err) => reply({ type: 'rc-error', req: msg.req ?? null, error: err.message }),
    );
    return true;
  }

  function onStewardConnected(send) {
    send(snapshot());
    send({ type: 'rc-settings', settings: publicSettings() });
  }

  // ------------------------------------------------------------------ HTTP API

  async function api(req, res, url, { json, readBody }) {
    try {
      if (url === '/api/rc/settings' && req.method === 'GET') return json(res, 200, publicSettings());
      if (url === '/api/rc/settings' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 128 * 1024)).toString('utf8'));
        const saved = saveSettings(body);
        broadcastStewards({ type: 'rc-settings', settings: saved });
        return json(res, 200, saved);
      }
      if (url === '/api/rc/results.json') return json(res, 200, { session: sessionLabel(), rows: rc.classification() });
      if (url === '/api/rc/results.csv') {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="egt3-results-${new Date().toISOString().slice(0, 10)}.csv"` });
        return res.end('﻿' + rc.resultsCsv());
      }
      if (url === '/api/rc/results-discord' && req.method === 'POST') {
        if (!discord.enabled('postResults')) throw new Error('Add a Discord webhook in settings first');
        await discord.post('postResults', { embeds: [resultsEmbed(rc.classification(), `Results · ${sessionLabel()}`)] });
        return json(res, 200, { ok: true });
      }
      if (url === '/api/rc/discord-test' && req.method === 'POST') {
        if (!discord.enabled('test')) throw new Error('Add a Discord webhook in settings first');
        await discord.post('test', { content: 'eGT3 Race Control is connected to this channel.' });
        return json(res, 200, { ok: true });
      }
      if (url === '/api/rc/obs-test' && req.method === 'POST') {
        await obs.connect({ host: settings.obs.host, port: settings.obs.port, password: settings.obs.password });
        const v = await obs.request('GetVersion');
        return json(res, 200, { ok: true, obs: v.obsVersion, websocket: v.obsWebSocketVersion });
      }
      if (url === '/api/rc/csp-snippet') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(cspSnippet(settings));
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      return json(res, err.code === 413 ? 413 : 400, { error: err.message });
    }
  }

  // the driver script, so it can be downloaded from the panel and hosted
  const driverFile = [path.join(overlayDir, '..', 'driver', 'egt3-race-control.lua')].find((p) => fs.existsSync(p));

  return {
    rc,
    onLive,
    onBridgeMessage,
    onBridgeConnected: () => sendConfig(),
    onFeedMessage,
    onStewardConnected,
    onRaceEvent: (ev) => { if (ev.kind === 'overtake') rc.onOvertake(ev); },
    api,
    driverFile,
    publicFlag: () => ({ state: rc.flag.state, speed: rc.flag.speed, text: FLAG_TEXT[rc.flag.state] }),
  };
}

function sanitize(p) {
  if (!p || typeof p !== 'object') return {};
  const out = {};
  const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  if (typeof p.stewardName === 'string') out.stewardName = p.stewardName.replace(/[<>&"'`]/g, '').trim().slice(0, 32) || 'Steward';
  for (const [k, lo, hi] of [['fcySpeed', 30, 200], ['scSpeed', 30, 250], ['vscSpeed', 30, 250], ['dtLaps', 1, 10], ['sgSeconds', 1, 60], ['convertDT', 0, 120], ['convertSG', 0, 180], ['contactMinKmh', 0, 100], ['wallMinKmh', 0, 200]]) {
    if (k in p) out[k] = num(p[k], lo, hi, DEFAULTS[k]);
  }
  if (p.trackLimits) {
    out.trackLimits = {
      auto: !!p.trackLimits.auto, warnAt: num(p.trackLimits.warnAt, 1, 20, 3),
      penaltyEvery: num(p.trackLimits.penaltyEvery, 1, 10, 1), penaltySeconds: num(p.trackLimits.penaltySeconds, 1, 60, 5),
    };
  }
  if (Array.isArray(p.hiddenNames)) out.hiddenNames = p.hiddenNames.map((n) => String(n).trim().slice(0, 64)).filter(Boolean).slice(0, 20);
  if (p.notify && typeof p.notify === 'object') out.notify = Object.fromEntries(Object.entries(p.notify).map(([k, v]) => [k, !!v]));
  if (p.discord) out.discord = { postPenalties: !!p.discord.postPenalties, postDecisions: !!p.discord.postDecisions, postResults: !!p.discord.postResults, postClips: !!p.discord.postClips };
  if (p.obs) {
    out.obs = {
      host: String(p.obs.host || '127.0.0.1').trim().slice(0, 64), port: num(p.obs.port, 1, 65535, 4455),
      preroll: num(p.obs.preroll, 1, 30, 6), after: num(p.obs.after, 1, 30, 6), clean: !!p.obs.clean,
      cam: ['chase', 'tv', 'car', 'cockpit', 'heli'].includes(p.obs.cam) ? p.obs.cam : 'chase',
    };
  }
  if (p.relay) out.relay = { url: cleanUrl(p.relay.url) };
  if ('scriptUrl' in p) out.scriptUrl = cleanUrl(p.scriptUrl);
  if ('soundsUrl' in p) out.soundsUrl = cleanUrl(p.soundsUrl);
  if (p.hotkeys && typeof p.hotkeys === 'object') {
    out.hotkeys = {};
    for (const [action, hk] of Object.entries(p.hotkeys)) {
      if (!['fcy', 'vsc', 'sc', 'green', 'stamp', 'live'].includes(action)) continue;
      out.hotkeys[action] = hk && Number.isInteger(hk.key) && hk.key > 0 && hk.key < 256 ? { key: hk.key, ctrl: !!hk.ctrl, shift: !!hk.shift } : {};
    }
  }
  if ('sound' in p) out.sound = !!p.sound;
  return out;
}

function cleanUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (!/^https?:\/\/[^\s'"]+$/.test(s)) throw new Error(`Not a web address: ${s.slice(0, 60)}`);
  return s.replace(/\/+$/, '');
}

export function cspSnippet(s) {
  const lines = [
    '; eGT3 Race Control: paste into the server\'s CSP extra options',
    '; (Assetto Hosting panel: CSP Options > CSP Extra Options)',
    '',
    '[SCRIPT_EGT3_RACE_CONTROL]',
    `SCRIPT = '${s.scriptUrl || 'https://YOUR-HOST/egt3-race-control.lua'}'`,
    '',
    '[EGT3_RACE_CONTROL]',
  ];
  if (s.soundsUrl) lines.push(`SOUNDS = '${s.soundsUrl}'`);
  if (s.relay?.url) lines.push(`RELAY = '${s.relay.url}'`);
  return lines.join('\r\n') + '\r\n';
}
