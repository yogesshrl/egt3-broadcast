// Replay files: the real running order, worked out from the .acreplay file AC is playing.
//
// AC stores the lap counter, last lap and best lap of one car only: the one whose driver saved the replay. Every other
// car reads lap 0 for the whole race, so AC's own position puts the replay's owner first as soon as they finish a lap
// and sorts the rest by where they are on the track. The file does keep every car's lap timer, and that goes back to
// zero at the line, so laps, lap times and positions can be rebuilt for any moment.
//
// Which moment is on screen is found by matching the cars' positions with the file. That needs nothing from AC about
// the replay itself, and holds when the replay is paused, slowed down, skipped or rewound.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const inflate = promisify(zlib.inflate);

const VERSION = 16;
const WHEELS = [40, 52, 64, 76]; // x, y, z of each wheel inside a car's frame
const LAP_TIMER = 240;
const MIN_LAP = 10000;           // ms: a timer going back sooner than this isn't a lap
const LINE_RADIUS = 80;          // m from where the others cross: also covers the pit lane
const MAX_STEP = 5;              // m in one frame; more is a teleport
const GRID_DISTANCE = 600;       // m driven since the start: until then a car can still be behind the line
const ABSENT_DISTANCE = 100;     // m: empty server slots and parked cars never get this far
const MATCH_GOOD = 4;            // m between the live cars and the file
const LINE_SLACK = 1500;         // ms: AC's track position and lap timer don't flip at the same instant
const JUMP = 3000;               // ms of replay between two frames: someone moved the slider

// ------------------------------------------------------------------ reading the file

class Reader {
  constructor(fh, size) { this.fh = fh; this.size = size; }
  async at(pos, len) {
    const n = Math.max(0, Math.min(len, this.size - pos));
    const buf = Buffer.allocUnsafe(n);
    let got = 0;
    while (got < n) {
      const { bytesRead } = await this.fh.read(buf, got, n - got, pos + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    return buf.subarray(0, got);
  }
}

function strings(buf, pos, count) {
  const out = [];
  for (let k = 0; k < count; k++) {
    if (pos + 4 > buf.length) throw new Error('cut off');
    const n = buf.readUInt32LE(pos); pos += 4;
    if (n > 512 || pos + n > buf.length) throw new Error('not a text field');
    out.push(buf.toString('utf8', pos, pos + n)); pos += n;
  }
  return { out, pos };
}

async function carHeader(rd, pos) {
  const buf = await rd.at(pos, 3000);
  const { out: [model, name], pos: p } = strings(buf, 0, 5); // model, driver, nation, team, skin
  const frames = buf.readUInt32LE(p);
  const wings = buf.readUInt32LE(p + 4);
  if (!/^[\w.-]+$/.test(model) || frames < 1 || wings > 64) throw new Error('not a car');
  return { model, name, frames, start: pos + p + 8, stride: 276 + 4 * wings };
}

/** Everything needed from one replay file. Throws if the file isn't laid out as expected. */
export async function readReplay(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const rd = new Reader(fh, (await fh.stat()).size);
    const head = await rd.at(0, 2000);
    if (head.readUInt32LE(0) !== VERSION) throw new Error(`replay version ${head.readUInt32LE(0)}`);
    const step = head.readDoubleLE(4);
    const { pos: h } = strings(head, 12, 3); // weather, track, layout
    const count = head.readUInt32LE(h);
    const trackFrames = head.readUInt32LE(h + 8);
    const objects = head.readUInt32LE(h + 12);
    if (!(step > 0 && step < 1000) || count < 1 || count > 256) throw new Error('unexpected header');

    let pos = h + 16 + trackFrames * (4 + 12 * objects);
    const cars = [];
    for (let i = 0; i < count; i++) {
      const c = await carHeader(rd, pos);
      const car = { name: c.name, x: new Float32Array(c.frames), z: new Float32Array(c.frames), resets: [] };
      const per = Math.max(1, Math.floor((4 << 20) / c.stride));
      let timer = 0;
      for (let f = 0; f < c.frames; f += per) {
        const n = Math.min(per, c.frames - f);
        const buf = await rd.at(c.start + f * c.stride, n * c.stride);
        if (buf.length < n * c.stride) throw new Error('cut off');
        for (let k = 0; k < n; k++) {
          const o = k * c.stride;
          let x = 0, z = 0;
          for (const w of WHEELS) { x += buf.readFloatLE(o + w); z += buf.readFloatLE(o + w + 8); }
          car.x[f + k] = x / 4;
          car.z[f + k] = z / 4;
          const now = buf.readUInt32LE(o + LAP_TIMER);
          if (f + k > 0 && now < timer - 1000 && timer >= MIN_LAP) car.resets.push({ f: f + k, ms: timer + Math.max(0, Math.round(step) - now) }); // the rest of the frame the line was in
          timer = now;
        }
      }
      cars.push(car);
      const end = c.start + c.frames * c.stride;
      pos = end + 4 + 8 * (await rd.at(end, 4)).readUInt32LE(0); // the owner's list of laps
    }
    const frames = Math.min(...cars.map((c) => c.x.length));
    return prepare({ step, frames, cars, ...(await raceClock(rd, pos, frames)) });
  } finally {
    await fh.close();
  }
}

/** CSP adds the session clock of every frame: ms to the start, and ms left. */
async function raceClock(rd, pos, frames) {
  const none = { clock: null, durationMs: 0 };
  try {
    const tag = Buffer.from('EXT_PERRACEFRAME_v1');
    const tail = await rd.at(pos, 64 << 20);
    const at = tail.indexOf(tag);
    if (at < 0) return none;
    const p = at + tag.length;
    const d = await inflate(tail.subarray(p + 4, p + 4 + tail.readUInt32LE(p)));
    if (d.length < frames * 16) return none;
    const clock = new Float64Array(frames);
    for (let f = 0; f < frames; f++) {
      clock[f] = -d.readFloatLE(f * 16);
      if (!Number.isFinite(clock[f])) return none;
    }
    const durationMs = Math.round(d.readFloatLE(4) - d.readFloatLE(0));
    return { clock, durationMs: durationMs > 0 && durationMs < 48 * 3600e3 ? durationMs : 0 };
  } catch { return none; }
}

const median = (list) => list.slice().sort((a, b) => a - b)[list.length >> 1];

/** Laps per car and when each car is off the grid. Split from reading, so it can be tested without a file. */
export function prepare(r) {
  // Frame times come from the frame count: the clock in the file wobbles by a few ms.
  let zero = 0;
  if (r.clock) { while (zero < r.frames - 1 && r.clock[zero] < 0) zero++; }
  const offset = r.clock ? r.clock[zero] - zero * r.step : 0;
  r.startFrame = zero;
  r.timeAt = (f) => f * r.step + offset;

  const all = r.cars.flatMap((c) => c.resets.map((q) => [c.x[q.f], c.z[q.f]]));
  const line = all.length ? [median(all.map((p) => p[0])), median(all.map((p) => p[1]))] : null;
  for (const c of r.cars) {
    c.laps = c.resets.filter((q) => Math.hypot(c.x[q.f] - line[0], c.z[q.f] - line[1]) < LINE_RADIUS);
    let driven = 0, sinceStart = 0;
    c.driven = new Float32Array(r.frames);
    c.offGrid = r.frames;
    for (let f = 1; f < r.frames; f++) {
      const d = Math.hypot(c.x[f] - c.x[f - 1], c.z[f] - c.z[f - 1]);
      if (d < MAX_STEP) {
        driven += d;
        if (f > zero) sinceStart += d;
      }
      c.driven[f] = driven;
      if (sinceStart > GRID_DISTANCE && c.offGrid === r.frames) c.offGrid = f;
    }
    c.absent = driven < ABSENT_DISTANCE;
  }
  const lengths = r.cars.flatMap((c) => c.laps.slice(1).map((q, k) => c.driven[q.f] - c.driven[c.laps[k].f]));
  r.lapLength = lengths.length ? median(lengths) : 0;
  r.grid = startingGrid(r);
  return r;
}

/**
 * Place on the starting grid per car, or null when the replay doesn't have the start. Cars are placed along the way
 * the first car over the line came up to it one lap later.
 */
function startingGrid(r) {
  const f0 = r.startFrame;
  const there = r.cars.filter((c) => !c.absent);
  const guide = there.filter((c) => c.laps.length).sort((a, b) => a.laps[0].f - b.laps[0].f)[0];
  if (!guide) return null;
  const soon = Math.min(r.frames - 1, f0 + Math.round(300 / r.step));
  const standing = median(there.map((c) => c.driven[soon] - c.driven[f0])) < 3;
  if (r.clock ? r.clock[0] >= 0 : !standing) return null;

  const line = guide.laps[0].f;
  const path = [];
  for (let f = line; f > f0 && guide.driven[line] - guide.driven[f] < GRID_DISTANCE; f--) path.push(f);
  for (let f = line + 1; f < r.frames && guide.driven[f] - guide.driven[line] < 100; f++) path.push(f);
  const along = (c) => {
    let best = Infinity, at = 0;
    for (const f of path) {
      const d = Math.hypot(guide.x[f] - c.x[f0], guide.z[f] - c.z[f0]);
      if (d < best) { best = d; at = guide.driven[f]; }
    }
    return at;
  };
  const order = there.map((c) => [c, along(c)]).sort((a, b) => b[1] - a[1]).map(([c]) => c);
  return r.cars.map((c) => order.indexOf(c) + 1);
}

// ------------------------------------------------------------------ what is on screen

const lapsAt = (c, f) => { let n = 0; while (n < c.laps.length && c.laps[n].f <= f) n++; return n; };

/** When each car took the flag: { f, laps }, or nothing if the race wasn't over when the replay ends. */
export function finishes(r, { timed, laps, extra }) {
  const out = new Map();
  let lead = null; // the winner: most laps, then first there
  r.cars.forEach((c) => {
    let k;
    if (timed) {
      if (!r.clock || !r.durationMs) return;
      k = c.laps.findIndex((q) => r.timeAt(q.f) >= r.durationMs);
      if (k >= 0 && extra) k++;
    } else k = laps > 0 ? laps - 1 : -1;
    const q = c.laps[k];
    if (k >= 0 && q && (!lead || k + 1 > lead.laps || (k + 1 === lead.laps && q.f < lead.f))) lead = { f: q.f, laps: k + 1 };
  });
  if (!lead) return out;
  r.cars.forEach((c, i) => {
    const k = c.laps.findIndex((q) => q.f >= lead.f);
    if (k >= 0) out.set(i, { f: c.laps[k].f, laps: k + 1 });
  });
  return out;
}

export class ReplayOrder {
  /** documents: the "Assetto Corsa" folder in Documents. */
  constructor(documents) {
    this.documents = documents;
    this.log = (text) => console.log(`[replay] ${text}`);
    this.reset();
  }

  reset() {
    this.state = 'idle'; // idle | loading | ready | failed
    this.data = null;
    this.frame = 0;
    this.last = null;
    this.fin = null;
    this.counted = new Map();
  }

  /** The file AC was started with. */
  file() {
    const ini = fs.readFileSync(path.join(this.documents, 'cfg', 'race.ini'), 'utf8');
    const part = /^\[REPLAY\]([^[]*)/mi.exec(ini)?.[1] || '';
    const name = /^\s*FILENAME\s*=\s*(.+?)\s*$/mi.exec(part)?.[1];
    if (!name || !/^\s*ACTIVE\s*=\s*1/mi.test(part)) throw new Error('AC was not started with a replay file');
    return path.resolve(this.documents, 'replay', name);
  }

  load() {
    this.state = 'loading';
    const started = Date.now();
    this.loading = Promise.resolve().then(() => readReplay(this.file())).then((r) => {
      this.data = r;
      this.state = 'ready';
      this.log(`read ${r.cars.length} cars, ${Math.round(r.frames * r.step / 1000)} s in ${Date.now() - started} ms`);
    }).catch((err) => {
      this.state = 'failed';
      this.log(`can't read the replay file (${err.message}); counting laps from what is watched`);
    });
  }

  /**
   * A frame from AC while a replay file plays, with laps, lap times and positions put right. Returns null while the
   * file is being read.
   */
  fix(msg) {
    if (this.state === 'idle') this.load();
    if (this.state === 'loading') return null;
    if (this.state === 'ready') {
      const f = this.find(msg);
      if (f !== null) return this.fromFile(msg, f);
    }
    return this.fromWatching(msg);
  }

  // ---- finding the moment

  error(cars, f) {
    let sum = 0;
    for (const [c, x, z] of cars) sum += Math.min(50, Math.hypot(c.x[f] - x, c.z[f] - z));
    return sum / cars.length;
  }

  find(msg) {
    const r = this.data;
    const cars = [];
    for (const c of msg.cars) {
      const rec = r.cars[c.i];
      if (rec && !rec.absent && Number.isFinite(c.x) && Number.isFinite(c.z)) cars.push([rec, c.x, c.z]);
    }
    if (!cars.length) return null;

    let best = { f: 0, err: Infinity };
    const scan = (from, to, by, hint = null) => {
      for (let f = Math.max(0, from); f <= Math.min(r.frames - 1, to); f += by) {
        // where nothing moves every frame fits: take the one closest to where we expect to be
        const err = this.error(cars, f) + (hint === null ? 0 : 0.0005 * Math.abs(f - hint));
        if (err < best.err) best = { f, err };
      }
    };
    const near = (f) => scan(f - Math.round(1500 / r.step), f + Math.round(3000 / r.step), 1, f);
    // AC's clock first: on the grid nothing moves, and only the clock tells the moments apart.
    if (Number.isFinite(msg.session.clock) && r.clock) near(Math.min(r.frames - 1, Math.max(0, Math.round((msg.session.clock - r.timeAt(0)) / r.step))));
    if (best.err > MATCH_GOOD) near(this.frame);
    if (best.err > MATCH_GOOD) {
      const by = Math.max(1, Math.round(300 / r.step));
      best = { f: 0, err: Infinity };
      scan(0, r.frames - 1, by);
      const c = best.f;
      scan(c - by, c + by, 1);
    }
    if (best.err > MATCH_GOOD) return null; // another file, or something moved the cars
    this.frame = best.f;

    // Between two frames of the file, along the way the cars are going: gaps need better than one frame.
    let a = 0, b = 0;
    const f0 = Math.max(0, best.f - 1), f1 = Math.min(r.frames - 1, best.f + 1);
    for (const [c, x, z] of cars) {
      const vx = (c.x[f1] - c.x[f0]) / (f1 - f0 || 1), vz = (c.z[f1] - c.z[f0]) / (f1 - f0 || 1);
      if (Math.hypot(vx, vz) > MAX_STEP) continue;
      a += (x - c.x[best.f]) * vx + (z - c.z[best.f]) * vz;
      b += vx * vx + vz * vz;
    }
    return best.f + (b > 1e-6 ? Math.max(-1, Math.min(1, a / b)) : 0);
  }

  // ---- the order at that moment

  fromFile(msg, f) {
    const r = this.data;
    const s = msg.session;
    const race = s.kind === 3;
    const t = r.timeAt(f);
    const key = `${s.kind}|${s.timed}|${s.laps}|${s.extra}`;
    if (this.fin?.key !== key) this.fin = { key, map: race ? finishes(r, s) : new Map() };
    const slack = Math.round(LINE_SLACK / r.step);

    const cars = msg.cars.map((c) => {
      const rec = r.cars[c.i];
      if (!rec) return c;
      if (rec.absent) return { ...c, con: false, fin: false, lap: 0, key: -Infinity };
      let lap = lapsAt(rec, f);
      // right at the line, go by which side the car is on
      if (c.spl < 0.1 && lapsAt(rec, f + slack) > lap) lap++;
      else if (c.spl > 0.9 && lap > 0 && lapsAt(rec, f - slack) < lap) lap--;

      const grid = race && lap === 0 && c.spl > 0.5 && f < rec.offGrid;
      // a car put back in its pit box can be further round the lap than it has driven: that doesn't gain it places
      const from = lap > 0 ? Math.min(f, rec.laps[lap - 1].f) : r.startFrame;
      const far = !grid && r.lapLength ? Math.max(0, (rec.driven[Math.floor(Math.max(0, f))] - rec.driven[Math.floor(from)]) / r.lapLength) + 0.03 : 1;
      const prog = lap + Math.min(c.spl, far) - (grid ? 1 : 0);
      const end = this.fin.map.get(c.i);
      const fin = !!end && lap >= end.laps;
      const done = rec.laps.slice(0, fin ? end.laps : lap).map((q, k) => this.lapTime(rec, k, race));
      const timed = done.filter((ms) => ms > 0);
      const began = lap > 0 ? r.timeAt(rec.laps[lap - 1].f) : race && r.clock ? 0 : null;
      return {
        ...c,
        lap: fin ? end.laps : lap,
        fin, grid, prog,
        start: r.grid ? r.grid[c.i] : 0,
        con: true,
        last: done.at(-1) || 0,
        best: timed.length ? Math.min(...timed) : 0,
        lt: began === null ? c.lt : Math.max(0, Math.round(t - began)),
        key: fin ? end.laps + 1e-9 * (r.frames - end.f) : prog,
      };
    });
    const jump = this.last !== null && Math.abs(t - this.last) > JUMP;
    this.last = t;
    // race time, so gaps stay right when the replay is paused, slowed down or sped up
    const session = r.clock ? { ...s, clock: t } : s;
    if (r.clock && s.timed && r.durationMs) session.timeLeft = Math.round(r.durationMs - t);
    return { ...msg, t, jump, session, cars: place(cars) };
  }

  lapTime(rec, k, race) {
    const { f, ms } = rec.laps[k];
    if (k > 0) return ms;
    if (!race) return 0; // the first timer can run from long before the replay: online it counts from joining
    if (this.data.clock) return Math.round(this.data.timeAt(f));
    return ms <= f * this.data.step + 1000 ? ms : 0;
  }

  // ---- no usable file: count the laps that are watched

  fromWatching(msg) {
    const race = msg.session.kind === 3;
    const back = this.last !== null && msg.session.clock < this.last - 1000;
    this.last = msg.session.clock;
    if (back) this.counted.clear();
    const cars = msg.cars.map((c) => {
      let m = this.counted.get(c.i);
      if (!m) this.counted.set(c.i, m = { spl: c.spl, laps: 0, grid: c.spl > 0.5 });
      if (m.spl > 0.8 && c.spl < 0.2) { if (m.grid) m.grid = false; else m.laps++; }
      else if (m.spl < 0.2 && c.spl > 0.8) { if (m.laps) m.laps--; else m.grid = true; }
      m.spl = c.spl;
      const lap = Math.max(m.laps, c.lap);
      const grid = race && lap === 0 && m.grid;
      return { ...c, lap, grid, key: lap + c.spl - (grid ? 1 : 0) };
    });
    return { ...msg, cars: place(cars) };
  }
}

function place(cars) {
  const order = [...cars].sort((a, b) => b.key - a.key || a.i - b.i);
  const pos = new Map(order.map((c, k) => [c.i, k + 1]));
  return cars.map(({ key, ...c }) => ({ ...c, pos: pos.get(c.i) }));
}
