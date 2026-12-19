// Telemetry of every car: samples from the AC app in, complete laps on disk out.
//
//   <data>/telemetry/<session>/session.json      track and session
//   <data>/telemetry/<session>/laps.jsonl        one line per saved lap (who, lap, time, which channels are real)
//   <data>/telemetry/<session>/<lap id>.json.gz  the samples of that lap, one list per channel
//
// Only complete laps are saved: a lap starts and ends at the line, and one with a hole in it (the driver dropped out,
// went back to the pits, or a replay was open on this PC) is thrown away rather than shown with made-up data.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/** Order of the values in one sample. Keep in step with sample() in tel.lua. */
export const COLS = ['i', 'lap', 'p', 'spd', 'gas', 'brk', 'bl', 'steer', 'gear', 'rpm', 'gx', 'gz', 'x', 'z', 'pit'];
/** Channels saved with each lap, besides time (t) and position on track (p). */
export const CHANNELS = ['spd', 'gas', 'brk', 'steer', 'gear', 'rpm', 'gx', 'gz', 'x', 'z'];

const MAX_GAP = 1500;        // ms without a sample that breaks a lap
const MAX_JUMP = 0.03;       // part of a lap a car can't cover between two samples: it was moved
const MAX_LAP = 15 * 60000;  // ms; longer than this the car is parked
const LAP_TIME_WAIT = 4000;  // ms to wait for AC's own lap time, which arrives after the car crossed the line
const SETTLE = 500;          // ms until AC's valid/invalid verdict on that lap can be trusted
const MATCH = 300;           // ms our own timing may differ from AC's lap time and still be fitted to it
const MISMATCH = 2000;       // ms difference that means the samples aren't that lap
const RECEIVING = 2000;      // ms after the last sample we still call it receiving

const ID = /^[a-z0-9_-]{1,120}$/i;
const KIND = { 1: 'practice', 2: 'qualifying', 3: 'race', 4: 'hotlap' };

export class Telemetry {
  /** label(i) gives a car's driver: { name, number } */
  constructor({ dir, label, now = Date.now }) {
    this.dir = dir;
    this.label = label;
    this.now = now;
    this.on = false;
    this.track = null;
    this.kind = 0;
    this.error = '';
    this.seenAt = 0;
    this.queue = Promise.resolve(); // writes happen one after another
    this.session = null;
    this.clear();
  }

  clear() {
    this.cars = new Map();
    this.pending = [];
  }

  // ------------------------------------------------------------------ inputs

  setOn(on, error = '') {
    this.error = error;
    if (on === this.on) return;
    if (!on) this.finishPending();
    if (!on && !this.session?.laps.length) this.session = null; // a session nothing was saved in isn't kept
    this.on = on;
    this.clear();
  }

  setTrack(msg) {
    if (this.track && (this.track.id !== msg.id || this.track.layout !== msg.layout)) this.endSession();
    this.track = { id: msg.id, layout: msg.layout, name: msg.name, lengthM: msg.lengthM };
  }

  /** The next lap belongs to a new session. */
  endSession() {
    this.finishPending();
    this.clear();
    this.session = null;
  }

  onSamples(msg) {
    if (!this.on || !Number.isFinite(msg.t) || !Array.isArray(msg.c)) return;
    this.seenAt = this.now();
    for (const row of msg.c) {
      if (!Array.isArray(row)) continue;
      const s = { t: msg.t };
      COLS.forEach((k, n) => (s[k] = Number.isFinite(row[n]) ? row[n] : null));
      if (s.i === null || s.p === null) continue;
      this.sample(s);
    }
  }

  /** Normal timing frames: they carry AC's lap times. */
  onLive(msg) {
    this.kind = msg.session.kind;
    // The session being recorded exists from its first samples, before any lap is saved, so the page shows it rather
    // than the last session on disk.
    if (this.on && this.now() - this.seenAt < RECEIVING) this.openSession();
    if (!this.pending.length) return;
    const cars = new Map(msg.cars.map((c) => [c.i, c]));
    const at = this.now();
    this.pending = this.pending.filter((lap) => {
      const c = cars.get(lap.i);
      if (c && c.lap > lap.lapCount) {
        lap.counted ??= at;
        lap.official = c.last > 0 ? { ms: c.last, ok: !!c.lastOk } : null;
        if (at - lap.counted < SETTLE) return true;
      } else if (c && at - lap.doneAt < LAP_TIME_WAIT) return true;
      this.save(lap);
      return false;
    });
  }

  // ------------------------------------------------------------------ cutting samples into laps

  sample(s) {
    let car = this.cars.get(s.i);
    const prev = car?.prev;
    if (!car) { car = { lap: null, seen: {} }; this.cars.set(s.i, car); }
    if (prev && s.t <= prev.t && prev.t - s.t < MAX_GAP) return; // same moment twice
    car.prev = s;
    this.notice(car.seen, s);
    if (!prev) return;

    let step = s.p - prev.p;
    const crossed = step < -0.5;
    if (crossed) step += 1;
    const back = step > 0.5; // over the line backwards
    if (back) step -= 1;
    if (back || Math.abs(step) > MAX_JUMP || s.t - prev.t > MAX_GAP || s.t < prev.t) { car.lap = null; return; }

    if (crossed) {
      const part = step > 0 ? (1 - prev.p) / step : 0;
      const line = prev.t + (s.t - prev.t) * part;
      if (car.lap) this.complete(car.lap, { ...prev, t: line, p: 1 });
      car.lap = { i: s.i, driver: this.label(s.i), start: line, lapCount: s.lap, samples: [{ ...s, t: line, p: 0 }] };
    }
    const lap = car.lap;
    if (!lap) return;
    if (s.t - lap.start > MAX_LAP) { car.lap = null; return; }
    // Some tracks count the lap a few metres before or after the start of the spline, so the count is read mid-lap.
    if (s.p > 0.3 && s.p < 0.7) lap.lapCount = s.lap;
    lap.samples.push(s);
  }

  /** Which channels AC fills in for this car, for the live view. */
  notice(seen, s) {
    for (const k of ['gas', 'steer', 'gear', 'rpm']) if (s[k]) seen[k] = true;
    if (s.bl) seen.lights = true;
    if (s.brk > 5 && s.brk < 95) seen.pedal = (seen.pedal || 0) + 1;
  }

  complete(lap, last) {
    lap.samples.push(last);
    lap.dur = last.t - lap.start;
    lap.doneAt = this.now();
    if (this.label(lap.i).name !== lap.driver.name) return; // someone else took the seat
    this.pending.push(lap);
  }

  finishPending() {
    for (const lap of this.pending) this.save(lap);
    this.pending = [];
  }

  // ------------------------------------------------------------------ saving

  save(lap) {
    const { official } = lap;
    const diff = official ? official.ms - lap.dur : 0;
    // A race's first lap counts from the lights, not from the line: its time is longer than its samples.
    const first = this.kind === 3 && lap.lapCount === 0;
    if (official && !first && Math.abs(diff) > MISMATCH) return;
    const fit = official && Math.abs(diff) <= MATCH ? official.ms / lap.dur : 1;

    const data = columns(lap.samples, lap.start, fit);
    const session = this.openSession();
    const n = lap.lapCount + 1;
    let id = `c${lap.i}_l${String(n).padStart(3, '0')}`;
    while (session.ids.has(id)) id += 'b';
    session.ids.add(id);
    const entry = {
      id, car: lap.i, name: lap.driver.name, number: lap.driver.number, lap: n,
      ms: official ? official.ms : Math.round(lap.dur), traceMs: Math.round(lap.dur * fit),
      timed: !!official, ok: official ? official.ok : null, pit: lap.samples.some((s) => s.pit), have: data.have,
    };
    session.laps.push(entry);

    this.write(async () => {
      await fsp.mkdir(session.dir, { recursive: true });
      if (!session.written) {
        await fsp.writeFile(path.join(session.dir, 'session.json'), JSON.stringify(session.info, null, 2));
        session.written = true;
      }
      await fsp.writeFile(path.join(session.dir, `${id}.json.gz`), await gzip(JSON.stringify(data.cols)));
      await fsp.appendFile(path.join(session.dir, 'laps.jsonl'), JSON.stringify(entry) + '\n'); // last: a listed lap has its samples
      session.saved += 1; // only now can the page read it: counting it earlier made the page load the list too soon and miss it
    });
  }

  write(job) {
    this.queue = this.queue.then(job).then(
      () => { this.error = ''; },
      (err) => { this.error = `could not save: ${err.message}`; console.error('[telemetry]', this.error); },
    );
  }

  openSession() {
    if (this.session) return this.session;
    const d = new Date(this.now());
    const two = (v) => String(v).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    const kind = KIND[this.kind] || 'session';
    const track = String(this.track?.id || 'track').replace(/[^a-z0-9]+/gi, '-').slice(0, 60);
    const base = `${stamp}_${track}_${kind}`;
    let id = base;
    for (let k = 2; fs.existsSync(path.join(this.dir, id)); k++) id = `${base}-${k}`;
    this.session = {
      id, dir: path.join(this.dir, id), laps: [], saved: 0, ids: new Set(), written: false,
      info: { id, startedAt: d.toISOString(), kind, track: this.track?.name || '', layout: this.track?.layout || '', lengthM: this.track?.lengthM || 0 },
    };
    return this.session;
  }

  // ------------------------------------------------------------------ output

  status() {
    const receiving = this.on && this.now() - this.seenAt < RECEIVING;
    const saved = this.session?.saved || 0;
    const last = saved ? this.session.laps[saved - 1] : null;
    return {
      type: 'telemetry', on: this.on, receiving, cars: receiving ? this.freshCars().length : 0,
      session: this.session?.id || null, laps: saved,
      last: last ? { name: last.name, lap: last.lap, ms: last.ms } : null,
      error: this.error, dir: this.dir,
    };
  }

  freshCars() {
    const cars = [...this.cars.values()].filter((c) => c.prev);
    const newest = Math.max(...cars.map((c) => c.prev.t));
    return cars.filter((c) => newest - c.prev.t < RECEIVING);
  }

  /** What every car is doing right now. A channel AC hasn't filled in yet is null, not zero. */
  live() {
    if (!this.on || this.now() - this.seenAt >= RECEIVING) return [];
    return this.freshCars().map(({ prev: s, seen }) => ({
      ...this.label(s.i), spd: s.spd, pit: !!s.pit, lap: s.lap,
      gas: seen.gas ? s.gas : null,
      brk: seen.pedal >= 5 ? s.brk : seen.lights ? (s.bl ? 100 : 0) : null,
      pedal: seen.pedal >= 5,
      steer: seen.steer ? s.steer : null, gear: seen.gear ? s.gear : null, rpm: seen.rpm ? s.rpm : null,
    }));
  }

  async sessions() {
    const names = await fsp.readdir(this.dir).catch(() => []);
    const out = [];
    for (const id of names.filter((n) => ID.test(n)).sort().reverse()) {
      const s = await this.readSession(id);
      if (s) out.push({ ...s.info, laps: s.laps.length, drivers: new Set(s.laps.map((l) => l.name)).size });
    }
    const now = this.session;
    if (now && !out.some((s) => s.id === now.id)) out.unshift({ ...now.info, laps: 0, drivers: 0 }); // nothing on disk yet
    return out;
  }

  async readSession(id) {
    if (!ID.test(String(id))) return null;
    try {
      const info = JSON.parse(await fsp.readFile(path.join(this.dir, id, 'session.json'), 'utf8'));
      const text = await fsp.readFile(path.join(this.dir, id, 'laps.jsonl'), 'utf8').catch(() => '');
      const laps = text.split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }); // a half-written last line is skipped
      return { info, laps };
    } catch {
      return id === this.session?.id ? { info: this.session.info, laps: [] } : null; // recording, no lap saved yet
    }
  }

  async readLap(session, id) {
    if (!ID.test(String(session)) || !ID.test(String(id))) return null;
    try {
      return JSON.parse(await gunzip(await fsp.readFile(path.join(this.dir, session, `${id}.json.gz`))));
    } catch { return null; }
  }

  async api(req, res, url, { json }) {
    if (req.method !== 'GET') return json(res, 405, { error: 'GET only' });
    const q = new URLSearchParams((req.url || '').split('?')[1] || '');
    let out = null;
    if (url === '/api/telemetry/sessions') out = { sessions: await this.sessions() };
    if (url === '/api/telemetry/session') out = await this.readSession(q.get('id'));
    if (url === '/api/telemetry/lap') out = await this.readLap(q.get('session'), q.get('id'));
    return out ? json(res, 200, out) : json(res, 404, { error: 'not found' });
  }
}

/**
 * Samples to one list per channel. A channel that never changes during a whole lap wasn't sent by AC: it's left out,
 * so it can't pass for a driver who never touched the throttle. Online, brake is only known as lights on or off.
 */
export function columns(samples, start, fit = 1) {
  const cols = { t: samples.map((s) => Math.round((s.t - start) * fit)), p: samples.map((s) => s.p) };
  const have = {};
  const pressed = samples.filter((s) => s.brk > 5);
  const between = pressed.filter((s) => s.brk < 95).length;
  const pedal = between >= 5 && between > pressed.length * 0.05;
  for (const k of CHANNELS) {
    const v = k === 'brk' && !pedal ? samples.map((s) => (s.bl || s.brk > 5 ? 100 : 0)) : samples.map((s) => s[k]);
    const real = v.filter((x) => x !== null);
    const varies = real.length > v.length * 0.9 && real.some((x) => x !== real[0]);
    have[k] = k === 'brk' && varies && !pedal ? 'onoff' : varies;
    if (varies) cols[k] = v;
  }
  return { cols, have };
}
