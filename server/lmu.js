// Le Mans Ultimate as a source: turns copies of the game's shared memory into the same messages the AC app sends
// (track, meta, live, tel-data, incident), so timing, HUD, director, telemetry and race control work as they are.
// Pure data in / data out; lmusource.js does the talking to the game.

export const FLAG_RED = 100; // AC has no red flag of its own; the overlay draws this one red
const F = { NONE: 0, START: 1, YELLOW: 2, CHEQUERED: 13 };

// Offsets inside the game's records (64-bit build, all little endian).
const VEHICLE = 584, TELEM = 1888, SCORING = 548;
const POINTS = 400;             // corners of the track map
const LEARNED = 0.985;          // part of the lap that has to be driven before we draw it
const G = 9.81;
const YELLOW_HOLD = 4000;       // ms a local yellow stays up after the last report, so the bar doesn't flicker
const GREEN_FOR = 10000;        // ms the start flag shows
const STOPPED_AFTER = 4000;     // ms a car stands on track before it counts as stopped

const round = (v, d = 0) => { const m = 10 ** d; return Math.round(v * m) / m; };
const ms = (sec) => (Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0);

function text(buf, at, size) {
  let end = at;
  while (end < at + size && buf[end] !== 0) end++;
  const raw = buf.subarray(at, end);
  const s = raw.toString('utf8');
  return (s.includes('\uFFFD') ? raw.toString('latin1') : s).trim();
}

/** One copy of the shared memory (see lmu/LmuReader.cs) as plain values. Throws if it can't be what we expect. */
export function parseFrame(buf) {
  if (buf.length < 12) throw new Error('short frame');
  const nScoring = buf.readInt32LE(0), nVeh = buf.readInt32LE(4), nTel = buf.readInt32LE(8);
  if (nScoring !== SCORING || nVeh % VEHICLE || nTel % TELEM || buf.length !== 12 + nScoring + nVeh + nTel) throw new Error('unexpected frame size');
  const s = buf.subarray(12, 12 + nScoring);
  const f64 = (at) => s.readDoubleLE(at);
  const out = {
    track: text(s, 0, 64), session: s.readInt32LE(64), et: f64(68), endEt: f64(76), maxLaps: s.readInt32LE(84),
    length: f64(88), phase: s[108], yellow: s.readInt8(109), sectorFlags: [s.readInt8(110), s.readInt8(111), s.readInt8(112)],
    rain: f64(220), air: f64(228), road: f64(236), mode: s[284], server: text(s, 296, 32), wet: f64(332), grip: s[349],
    cars: [], tel: new Map(),
  };
  const v0 = 12 + nScoring;
  for (let o = v0; o < v0 + nVeh; o += VEHICLE) {
    const d = (at) => buf.readDoubleLE(o + at);
    out.cars.push({
      slot: buf.readInt32LE(o), name: text(buf, o + 4, 32), vehicle: text(buf, o + 36, 64), laps: buf.readInt16LE(o + 100),
      sector: buf.readInt8(o + 102), finish: buf.readInt8(o + 103), dist: d(104),
      best1: d(128), best: d(144), last1: d(152), last2: d(160), last: d(168), cur1: d(176), cur2: d(184),
      player: buf[o + 196] === 1, pits: buf[o + 198] === 1, place: buf[o + 199], cls: text(buf, o + 200, 32), lapStart: d(256),
      x: d(264), y: d(272), z: d(280), vx: d(288), vy: d(296), vz: d(304), ax: d(312), az: d(328),
      pitState: buf[o + 457], garage: buf[o + 507] === 1, bestLap1: buf.readFloatLE(o + 528), bestLap2: buf.readFloatLE(o + 532),
      file: text(buf, o + 544, 32),
    });
  }
  for (let o = v0 + nVeh; o < buf.length; o += TELEM) {
    const d = (at) => buf.readDoubleLE(o + at);
    out.tel.set(buf.readInt32LE(o), {
      gear: buf.readInt32LE(o + 352), rpm: d(356), gas: d(388), brk: d(396), steer: d(404), range: buf.readFloatLE(o + 692),
      hitAt: d(552), tyre: text(buf, o + 620, 18), model: text(buf, o + 796, 30),
    });
  }
  return out;
}

/** False when the numbers make no sense: the game changed its layout, or isn't on a track. */
function sane(f) {
  if (!f.track || !(f.length > 100 && f.length < 100000) || !(f.et >= 0) || !f.cars.length) return false;
  return f.cars.every((c) => c.place >= 1 && c.place <= 104 && c.laps >= 0 && Number.isFinite(c.dist) && Number.isFinite(c.x) && Number.isFinite(c.z));
}

export const kindOf = (session) => (session >= 10 ? 3 : session >= 5 && session <= 8 ? 2 : 1);

/** "Hyper", "LMP2_ELMS", "LMGT3" ... as short names, all classes the game has. */
export function classTag(raw) {
  const s = String(raw || '').toUpperCase();
  if (/HYPER|LMH|LMDH/.test(s)) return 'HYPER';
  if (/P2/.test(s)) return 'LMP2';
  if (/P3/.test(s)) return 'LMP3';
  if (/GT3/.test(s)) return 'LMGT3';
  if (/GTE/.test(s)) return 'GTE';
  return s.replace(/[^A-Z0-9]/g, '').slice(0, 7);
}

const numberIn = (vehicle) => (/#\s*(\d{1,3})\b/.exec(vehicle) || [])[1] || '';

export class LmuState {
  /** maps: { load(key), save(key, map) } keeps learned track outlines between runs. */
  constructor({ now = Date.now, maps = null } = {}) {
    this.now = now;
    this.maps = maps;
    this.ids = new Map();    // who sits in a slot -> our car index; slots are given to someone else after a driver leaves
    this.nextId = 0;
    this.extra = new Map();  // slot -> number, team, camera (from the game's web interface)
    this.wantFocus = -1;     // slot we asked the camera to follow
    this.webFocus = null;
    this.webYellow = null;
    this.shot = null;
    this.camErr = '';
    this.t = 0;
    this.lastEt = null;
    this.trackKey = '';
    this.resetSession();
    this.resend();
  }

  resetSession() {
    this.mem = new Map();
    this.startedAt = null;
    this.startSeen = false;
    this.phase = 0;
    this.yellowAt = [-Infinity, -Infinity, -Infinity];
  }

  /** The hub wants the track and the entry list again. */
  resend() {
    this.trackSent = false;
    this.metaSent = '';
  }

  // ------------------------------------------------------------------ from the game's web interface (all optional)

  setStandings(list) {
    if (!Array.isArray(list)) return;
    this.extra.clear();
    this.webFocus = -1;
    for (const e of list) {
      if (!Number.isInteger(e?.slotID)) continue;
      this.extra.set(e.slotID, { number: String(e.carNumber ?? '').trim(), team: String(e.fullTeamName ?? '').trim() });
      if (e.hasFocus === true || e.focus === true) this.webFocus = e.slotID;
    }
  }

  setSessionInfo(info) {
    this.webYellow = Array.isArray(info?.sectorFlag) ? info.sectorFlag.map((s) => s === 'YELLOW') : null;
  }

  /** The game's own outline: used until enough of the lap has been driven to know where the line and sectors are. */
  setTrackMap(points) {
    const main = (Array.isArray(points) ? points : []).filter((p) => p?.type === 0 && Number.isFinite(p.x) && Number.isFinite(p.z));
    if (main.length < 20) return;
    const step = Math.max(1, main.length / POINTS);
    const out = [];
    for (let k = 0; k < main.length; k += step) { const p = main[Math.floor(k)]; out.push([round(p.x, 1), round(-p.z, 1)]); }
    this.gameMap = { key: this.trackKey, points: out };
    if (!this.map.done) this.trackSent = false;
  }

  needsTrackMap() { return !!this.trackKey && !this.map.done && this.gameMap?.key !== this.trackKey; }

  slotOf(i) {
    for (const [slot, id] of this.current || []) if (id === i) return slot;
    return -1;
  }

  // ------------------------------------------------------------------ one frame

  /** Returns the messages for the hub. */
  frame(f) {
    if (!sane(f)) return [];
    const out = [];
    const kind = kindOf(f.session);

    // One clock that never runs backwards, although the game's starts again with every session.
    const restarted = this.lastEt !== null && (f.et < this.lastEt - 0.5 || f.session !== this.lastSession);
    if (restarted) { this.resetSession(); this.t += 1000; } else if (this.lastEt !== null) this.t += Math.max(0, f.et - this.lastEt) * 1000;
    const fresh = this.lastEt === null || restarted || f.et > this.lastEt; // the game updates positions less often than we look
    this.lastEt = f.et;
    this.lastSession = f.session;

    const key = `${f.track}|${Math.round(f.length)}`;
    if (key !== this.trackKey) this.newTrack(key);

    if (f.phase !== 9) this.phase = f.phase; // 9 is "paused": the race is where it was
    const started = this.phase >= 5;
    if (!started) this.startSeen = true;
    if (started && this.startedAt === null) this.startedAt = this.startSeen ? this.t : -Infinity;

    this.current = new Map();
    const cars = f.cars.map((c) => this.car(c, f, kind, started, fresh));
    if (fresh) this.learn(f);

    if (!this.trackSent) { const m = this.trackMsg(f); if (m) { out.push(m); this.trackSent = true; } }
    const meta = this.metaMsg(f);
    const text = JSON.stringify(meta);
    if (text !== this.metaSent) { this.metaSent = text; out.push(meta); }

    const { flag, note } = this.flagOf(f, kind, cars);
    const timed = !(f.maxLaps > 0 && f.maxLaps <= 1500); // same limit as the game's own graphics
    const leader = Math.max(0, ...cars.map((c) => c.lap));
    out.push({
      type: 'live', spec: 1, game: 'lmu', t: Math.round(this.t),
      session: {
        index: f.session, kind, timed, laps: timed ? 0 : f.maxLaps, extra: false,
        timeLeft: f.endEt > 0 ? Math.max(0, Math.round((f.endEt - f.et) * 1000)) : 0,
        clock: Math.round(f.et * 1000), toStart: -1, started, finished: this.phase === 8 && cars.every((c) => c.fin || c.ret || c.pit),
        leaderLaps: leader, flag, flagNote: note, flagCar: -1, online: false, replay: false,
      },
      focus: this.focus(f),
      cam: { shot: this.shot, sets: 1, carCams: 1, free: true, only: Object.keys(CAMERAS), err: this.camErr || undefined },
      weather: { air: round(f.air, 1), road: round(f.road, 1), rain: round(f.rain, 2), grip: round(1 - Math.max(0, f.wet) * 0.2, 3) },
      cars,
    });
    if (fresh) {
      out.push({ type: 'tel-data', t: Math.round(this.t), c: this.samples(f) });
      if (started) out.push(...this.incidents(f));
    }
    return out;
  }

  idFor(c) {
    const who = `${c.slot}|${c.file}|${c.vehicle}`; // not the driver's name: teams swap drivers, the car stays
    if (!this.ids.has(who)) this.ids.set(who, this.nextId++);
    return this.ids.get(who);
  }

  car(c, f, kind, started, fresh) {
    const i = this.idFor(c);
    this.current.set(c.slot, i);
    let m = this.mem.get(i);
    // off: has left the grid. Until then a car on lap 0 in the last part of the lap is behind the line, not ahead of it.
    if (!m) { m = { spl: null, prog: null, oddAt: null, off: started && !this.startSeen, best: [], bestLap: [] }; this.mem.set(i, m); }
    const spl = Math.min(0.99999, (((c.dist % f.length) + f.length) % f.length) / f.length);
    if (fresh || m.spl === null) {
      m.spl = spl;
      if (started && spl < 0.5) m.off = true;
      let prog = kind === 3 && c.laps === 0 && !m.off && spl > 0.5 ? spl - 1 : c.laps + spl;
      // The lap counter and the distance don't always change in the same moment. Until they agree again, count the
      // lap by where the car is: otherwise it jumps a whole lap for an instant, and every gap with it.
      const near = m.prog === null ? undefined : [prog - 1, prog, prog + 1].find((v) => Math.abs(v - m.prog) < 0.1);
      if (near === undefined || near === prog) m.oddAt = null;
      else {
        m.oddAt ??= this.t;
        if (this.t - m.oddAt < 3000) prog = near;
      }
      m.prog = prog;
    }
    const prog = m.prog;

    const sec = c.sector === 1 ? 0 : c.sector === 2 ? 1 : 2;
    const splits = [];
    if (sec >= 1) splits.push(ms(c.cur1));
    if (sec >= 2) splits.push(c.cur1 > 0 && c.cur2 > c.cur1 ? ms(c.cur2 - c.cur1) : 0);
    const three = (a, b, lap) => (a > 0 && b > a && lap > b ? [ms(a), ms(b - a), ms(lap - b)] : []);
    const lastSplits = three(c.last1, c.last2, c.last);
    m.bestLap = three(c.bestLap1, c.bestLap2, c.best);
    for (const list of [[ms(c.best1)], splits, lastSplits, m.bestLap]) list.forEach((v, k) => { if (v > 0 && !(m.best[k] <= v)) m.best[k] = v; });

    const box = c.pitState === 3 || c.garage;
    return {
      i, sid: i, pos: c.place, spl: round(spl, 5), lap: c.laps, prog: round(prog, 5),
      lt: started && c.lapStart > 0 ? Math.max(0, Math.round((f.et - c.lapStart) * 1000)) : 0,
      best: ms(c.best), last: ms(c.last), lastOk: c.last > 0, sec, splits, lastSplits,
      pit: c.pits || c.garage || c.pitState >= 2, box, con: true, hide: false,
      ret: c.finish === 2 || c.finish === 3, fin: c.finish === 1,
      spd: Math.round(Math.hypot(c.vx, c.vy, c.vz) * 3.6), comp: 0, x: round(c.x, 1), z: round(-c.z, 1), dist: round(Math.max(0, prog) * f.length, 1),
    };
  }

  focus(f) {
    const slot = this.webFocus !== null && this.webFocus >= 0 ? this.webFocus : this.wantFocus;
    if (this.current.has(slot)) return this.current.get(slot);
    const me = f.cars.find((c) => c.player);
    return me ? this.current.get(me.slot) : -1;
  }

  flagOf(f, kind, cars) {
    f.sectorFlags.forEach((v, k) => { if (this.webYellow ? this.webYellow[k] : v === 1) this.yellowAt[k] = this.t; });
    if (this.phase === 7) return { flag: FLAG_RED, note: 'Session stopped' };
    if (this.phase === 6) return { flag: F.YELLOW, note: 'Full course yellow' };
    if (this.phase === 8 || (kind === 3 && cars.some((c) => c.fin))) return { flag: F.CHEQUERED, note: '' };
    const s = this.yellowAt.flatMap((at, k) => (this.t - at < YELLOW_HOLD ? [k + 1] : []));
    if (this.phase >= 5 && s.length) return { flag: F.YELLOW, note: s.length === 3 ? 'All sectors' : `Sector ${s.join(' and ')}` };
    if (kind === 3 && this.startedAt !== null && this.t - this.startedAt < GREEN_FOR) return { flag: F.START, note: '' };
    return { flag: F.NONE, note: '' };
  }

  metaMsg(f) {
    return {
      type: 'meta', game: 'lmu', server: f.server || 'Le Mans Ultimate',
      cars: f.cars.map((c) => {
        const i = this.current.get(c.slot), x = this.extra.get(c.slot), t = f.tel.get(c.slot), m = this.mem.get(i);
        return {
          i, sid: i, name: c.name, nation: '', number: x?.number || numberIn(c.vehicle), team: x?.team || '', carId: c.file,
          car: t?.model || c.vehicle.replace(/\s*#\s*\d+.*$/, ''), brand: '', tyre: t?.tyre ? `(${t.tyre})` : '', cls: classTag(c.cls),
          remote: false, ai: false, bestSplits: Array.from({ length: 3 }, (_, k) => m.best[k] || 0), bestLapSplits: m.bestLap,
        };
      }),
    };
  }

  // ------------------------------------------------------------------ telemetry (order: COLS in telemetry.js)

  samples(f) {
    const num = (v, d = 0) => (Number.isFinite(v) ? round(v, d) : false);
    return f.cars.filter((c) => !c.garage).map((c) => {
      const t = f.tel.get(c.slot), m = this.mem.get(this.current.get(c.slot));
      return [
        this.current.get(c.slot), c.laps, num(m.spl, 5), num(Math.hypot(c.vx, c.vy, c.vz) * 3.6, 1),
        t ? num(t.gas * 100) : false, t ? num(t.brk * 100) : false, t && t.brk > 0.02 ? 1 : 0,
        t ? num(t.steer * (t.range > 0 ? t.range / 2 : 100)) : false, t ? t.gear : false, t ? num(t.rpm) : false,
        num(-c.ax / G, 2), num(-c.az / G, 2), num(c.x, 1), num(-c.z, 1), c.pits ? 1 : 0,
      ];
    });
  }

  // ------------------------------------------------------------------ incidents for race control and the automatic camera

  incidents(f) {
    const out = [];
    const report = (kind, a, b, v1) => out.push({ type: 'incident', kind, a: this.current.get(a.slot), b: b ? this.current.get(b.slot) : -1, v1: Math.round(v1), v2: Math.round(this.mem.get(this.current.get(a.slot)).spl * 10000), t: Math.round(f.et * 1000), text: '' });
    const hits = [];
    for (const c of f.cars) {
      const m = this.mem.get(this.current.get(c.slot));
      const speed = Math.hypot(c.vx, c.vz) * 3.6;
      if (speed > 60 && !c.pits) m.moving = true;
      if (speed < 5 && m.moving && !c.pits && !c.garage && c.finish === 0) {
        m.stoppedAt ??= this.t;
        if (this.t - m.stoppedAt >= STOPPED_AFTER) { m.moving = false; report('stopped', c, null, 0); }
      } else m.stoppedAt = null;

      const t = f.tel.get(c.slot);
      if (t) {
        if (m.hitAt !== undefined && t.hitAt > m.hitAt + 0.05 && f.et - t.hitAt < 2) hits.push(c);
        m.hitAt = t.hitAt;
      }
    }
    // The game says that a car was hit, not by whom: two cars side by side that both felt it hit each other. A knock felt
    // by one car alone can be a kerb, so it isn't reported.
    const used = new Set();
    for (const a of hits) {
      if (used.has(a.slot)) continue;
      const b = hits.filter((x) => x !== a && !used.has(x.slot)).map((x) => [Math.hypot(x.x - a.x, x.z - a.z), x]).filter(([d]) => d < 9).sort((p, q) => p[0] - q[0])[0]?.[1];
      if (!b) continue;
      used.add(a.slot); used.add(b.slot);
      const key = [a.slot, b.slot].sort((p, q) => p - q).join('-');
      this.contacts ??= new Map();
      if (this.t - (this.contacts.get(key) ?? -Infinity) < 5000) continue; // one touch, not ten
      this.contacts.set(key, this.t);
      const va = Math.hypot(a.vx, a.vz), vb = Math.hypot(b.vx, b.vz);
      report('contact', a, b, Math.abs(va - vb) * 36);
    }
    return out;
  }

  // ------------------------------------------------------------------ track map

  newTrack(key) {
    this.trackKey = key;
    this.trackSent = false;
    this.map = { pts: new Array(POINTS).fill(null), n: 0, done: false, splits: [0, 0, 0] };
    const saved = this.maps?.load(key);
    if (saved?.points?.length === POINTS) this.map = { pts: saved.points, n: POINTS, done: true, splits: saved.splits || [0, 0, 0] };
  }

  /** Every car on track draws the part it drives over; with a full field the map is there within a lap. */
  learn(f) {
    const map = this.map;
    for (const c of f.cars) {
      const m = this.mem.get(this.current.get(c.slot));
      const clean = !c.pits && !c.garage && c.pitState < 2 && Math.hypot(c.vx, c.vz) > 8;
      if (clean && !map.done) {
        const k = Math.floor(m.spl * POINTS) % POINTS;
        if (!map.pts[k]) { map.pts[k] = [round(c.x, 1), round(-c.z, 1)]; map.n++; }
      }
      // where the sector lines are: the place on the lap where the sector number changes
      const line = { '1>2': 1, '2>0': 2 }[`${m.sector}>${c.sector}`];
      if (clean && line && !map.splits[line] && m.lineSpl !== undefined && m.spl - m.lineSpl > 0 && m.spl - m.lineSpl < 0.02) {
        map.splits[line] = round((m.spl + m.lineSpl) / 2, 4);
        this.trackSent = false;
        if (map.done) this.maps?.save(this.trackKey, { points: map.pts, splits: map.splits });
      }
      m.sector = c.sector;
      m.lineSpl = m.spl;
    }
    if (!map.done && map.n >= POINTS * LEARNED) {
      fill(map.pts);
      map.done = true;
      this.trackSent = false;
      this.maps?.save(this.trackKey, { points: map.pts, splits: map.splits });
    }
  }

  trackMsg(f) {
    const game = this.gameMap?.key === this.trackKey ? this.gameMap.points : null;
    return {
      type: 'track', game: 'lmu', id: `lmu ${f.track}`, layout: String(Math.round(f.length)), name: f.track, lengthM: Math.round(f.length),
      splits: this.map.splits, points: this.map.done ? this.map.pts : game || [],
    };
  }
}

/** Holes in the outline: a straight line between the corners next to them. */
function fill(pts) {
  const n = pts.length;
  for (let k = 0; k < n; k++) {
    if (pts[k]) continue;
    let a = 1, b = 1;
    while (!pts[(k - a + n) % n]) a++;
    while (!pts[(k + b) % n]) b++;
    const p = pts[(k - a + n) % n], q = pts[(k + b) % n];
    pts[k] = [round(p[0] + (q[0] - p[0]) * a / (a + b), 1), round(p[1] + (q[1] - p[1]) * a / (a + b), 1)];
  }
}

/** Our camera names -> what the game's own broadcast panel asks for. */
export const CAMERAS = {
  tv: 'SCV_TRACKSIDE', chase: 'SCV_SWINGMAN', cockpit: 'SCV_COCKPIT', bonnet: 'SCV_NOSECAM', car: 'SCV_ONBOARD000', free: 'SCV_SPECTATOR',
};
