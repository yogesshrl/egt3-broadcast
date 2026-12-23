// Talks to Le Mans Ultimate: runs egt3-lmu-reader.exe for timing, and the game's own web interface (the one its broadcast
// panel uses, on this PC only) for cameras, car numbers and the track map. What it all means is worked out in lmu.js.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LmuState, parseFrame, CAMERAS } from './lmu.js';

const MAX_FRAME = 1 << 20;

/** Learned track maps, one small file per track. */
export function mapStore(dir) {
  const file = (key) => path.join(dir, `${key.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 8)}.json`);
  return {
    load(key) { try { return JSON.parse(fs.readFileSync(file(key), 'utf8')); } catch { return null; } },
    save(key, map) {
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file(key), JSON.stringify({ track: key, ...map })); } catch (err) { console.error('[lmu] map not saved:', err.message); }
    },
  };
}

/** Cuts the reader's output into frames: feed it chunks, it calls onFrame(tag, payload). */
export function frameSplitter(onFrame) {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    while (rest.length >= 8) {
      const n = rest.readInt32LE(4);
      if (rest.toString('latin1', 0, 3) !== 'LMU' || n < 0 || n > MAX_FRAME) throw new Error('the reader sent something unexpected');
      if (rest.length < 8 + n) return;
      onFrame(rest.toString('latin1', 0, 4), rest.subarray(8, 8 + n));
      rest = rest.subarray(8 + n);
    }
  };
}

/**
 * hub: { open(bridge), message(msg), close(bridge) }. While the game is on a track this source is the hub's bridge, in the
 * place of the AC app: bridge.send(json) receives what the hub would have told AC.
 */
export function startLmu({ hub, readerExe, readerArgs = [], dataDir, webPort = 6397, log = console.log }) {
  const state = new LmuState({ maps: mapStore(path.join(dataDir, 'lmu-tracks')) });
  const bridge = { readyState: 1, game: 'lmu', send: (text) => command(JSON.parse(text)), close() {} };
  let up = false;
  let child = null;
  let closing = false;
  let said = '';
  const say = (text) => { if (text !== said) { said = text; log(`[lmu] ${text}`); } };

  function setUp(on) {
    if (on === up) return;
    up = on;
    if (on) { state.resend(); hub.open(bridge); } else hub.close(bridge);
  }

  function onFrame(tag, payload) {
    if (tag === 'LMUE') { say(payload.toString('utf8')); return; }
    if (!payload.length) { say('waiting for Le Mans Ultimate'); setUp(false); return; }
    let list;
    try { list = state.frame(parseFrame(payload)); } catch (err) { say(`can't read the game's data: ${err.message}`); return; }
    if (!list.length) { say('Le Mans Ultimate is open, waiting for a session'); setUp(false); return; }
    say('connected to Le Mans Ultimate');
    if (!up) { setUp(true); list = [...state.frame(parseFrame(payload)).filter((m) => m.type !== 'live'), ...list.filter((m) => m.type === 'live')]; }
    for (const m of list) hub.message(m);
  }

  function run() {
    if (closing) return;
    child = spawn(readerExe, readerArgs, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const split = frameSplitter(onFrame);
    child.stdout.on('data', (d) => { try { split(d); } catch (err) { say(err.message); child.kill(); } });
    child.stdin.on('error', () => {});
    child.on('error', (err) => say(`could not start ${path.basename(readerExe)}: ${err.message}. Antivirus may have moved it.`));
    child.on('close', () => { setUp(false); if (!closing) setTimeout(run, 3000).unref(); });
  }
  run();

  // ------------------------------------------------------------------ the game's web interface

  function ask(method, url) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: webPort, path: url, method, timeout: 2000, headers: { accept: 'application/json', 'content-length': 0 } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { body += d; if (body.length > 8e6) req.destroy(new Error('answer too large')); });
        res.on('end', () => (res.statusCode < 300 ? resolve(body) : reject(new Error(`the game answered ${res.statusCode}`))));
      });
      req.on('timeout', () => req.destroy(new Error('no answer from the game')));
      req.on('error', reject);
      req.end();
    });
  }
  const read = async (url) => JSON.parse(await ask('GET', url));

  let polling = false;
  let mapTriedAt = 0;
  const poll = setInterval(async () => {
    if (!up || polling) return;
    polling = true;
    try {
      state.setStandings(await read('/rest/watch/standings'));
      state.setSessionInfo(await read('/rest/watch/sessionInfo'));
      if (state.needsTrackMap() && Date.now() - mapTriedAt > 10000) { mapTriedAt = Date.now(); state.setTrackMap(await read('/rest/watch/trackmap')); }
    } catch { state.setSessionInfo(null); state.webFocus = null; } // timing doesn't need any of this
    polling = false;
  }, 1000);

  // ------------------------------------------------------------------ what the director asks for

  let queue = Promise.resolve();
  let waiting = 0;
  function command(msg) {
    if (msg.type === 'hello' || msg.type === 'resync') { state.resend(); return; }
    if (msg.type !== 'shot' || waiting > 3) return;
    const type = CAMERAS[String(msg.shot || '').split(':')[0]];
    const slot = Number.isInteger(msg.car) ? state.slotOf(msg.car) : -1;
    waiting++;
    queue = queue.then(async () => {
      try {
        if (type) {
          await ask('PUT', `/rest/watch/focus/${type}/GROUP1/false`);
          state.shot = msg.shot;
        }
        // choosing a camera can move it to another car: say again which one we want
        const car = slot >= 0 ? slot : type ? state.wantFocus : -1;
        if (car >= 0) { await ask('PUT', `/rest/watch/focus/${car}`); state.wantFocus = car; state.webFocus = null; }
        state.camErr = '';
      } catch (err) {
        state.camErr = `Le Mans Ultimate did not take the camera change (${err.message})`;
      }
      waiting--;
    });
  }

  return {
    state,
    stop() { closing = true; clearInterval(poll); child?.stdin.end(); setUp(false); },
  };
}
