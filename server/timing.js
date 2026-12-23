// Timing engine: turns raw bridge frames into broadcast state (order, gaps, sectors, events).
// Everything here is pure data in / data out, so it can be tested without AC.

export const SessionKind = { 1: 'PRACTICE', 2: 'QUALIFYING', 3: 'RACE', 4: 'HOTLAP' };
export const Flag = { NONE: 0, START: 1, YELLOW: 2, BLACK: 5, PENALTY: 8, BLUE: 12, CHEQUERED: 13, WHITE: 14 };

const CHECKPOINTS = 200;        // timing lines per lap for live race gaps
const KEEP_LAPS = 3;            // how many laps of crossings to keep per car
const OVERTAKE_CONFIRM = 1500;  // ms a position change must hold before we call it
const BATTLE_GAP = 1.0;         // s interval that counts as a battle
const BATTLE_HOLD = 6000;       // ms the gap must stay under BATTLE_GAP
const BATTLE_REANNOUNCE = 60000;

export class RaceState {
  constructor(emit = () => {}) {
    this.emit = emit;
    this.track = null;
    this.meta = new Map();
    this.server = '';
    this.sharedNumber = false; // every car has the same number (entry list without skins set up)
    this.fromReplay = false;   // AC was already in a replay when we connected: the replay is what we're timing
    this.held = false;         // a replay is open during a live session: last live standings are kept
    this.pausedMs = 0;         // AC clock time the race stood still for (offline, a replay pauses it)
    this.sectorBest = new Map(); // class -> best time per sector
    this.resetSession();
  }

  resetSession() {
    this.sessionKey = null;
    this.lastClock = null;
    this.cars = new Map();
    this.sessionBest = 0;
    this.sessionBestCar = -1;
    this.classBest = new Map(); // class -> { ms, i }: cars of different classes don't race for the same fastest lap
    this.flag = null;
    this.winners = new Set();
    this.started = false;
    this.battles = new Map();
    this.battleAnnounced = new Map();
    this.rows = [];
    this.classes = [];   // the same rows, one list per class
    this.lastLive = null;
    this.recentOvertakes = [];
  }

  // ------------------------------------------------------------------ inputs

  ingestTrack(msg) {
    msg.name = clean(msg.name);
    // another track: AC was restarted, so whatever we were holding is over
    if (this.track && (this.track.id !== msg.id || this.track.layout !== msg.layout)) { this.resetSession(); this.held = false; }
    this.track = msg;
    this.emit('track', msg);
  }

  ingestMeta(msg) {
    this.server = msg.server || '';
    for (const c of msg.cars || []) this.meta.set(c.i, c);
    const numbers = [...this.meta.values()].map((c) => clean(String(c.number ?? '')));
    this.sharedNumber = numbers.length > 1 && numbers.every((n) => n === numbers[0]);
    this.refreshBestSectors();
  }

  refreshBestSectors() {
    this.sectorBest = new Map();
    for (const m of this.meta.values()) (m.bestSplits || []).forEach((v, k) => this.noteSector(clean(m.cls), k, v));
  }

  noteSector(cls, k, v) {
    if (!(v > 0)) return;
    if (!this.sectorBest.has(cls)) this.sectorBest.set(cls, []);
    const best = this.sectorBest.get(cls);
    if (!best[k] || v < best[k]) best[k] = v;
  }

  // ------------------------------------------------------------------ classes (Le Mans Ultimate; AC has one, called '')

  get multiClass() { return this.classes.length > 1; }

  classOf(i) { return clean(this.meta.get(i)?.cls); }

  /** The field in race order, one list per class. Just the one list when everybody is in the same class. */
  groups() {
    const by = new Map();
    for (const r of this.rows) {
      if (!by.has(r.cls)) by.set(r.cls, []);
      by.get(r.cls).push(r);
    }
    return by.size > 1 ? [...by.values()] : [this.rows];
  }

  /**
   * A replay opened during a live session shows old laps and has no session clock. Those frames are skipped, so the
   * standings stay as they were and nothing is announced twice. Returns false for a skipped frame.
   */
  ingestLive(msg) {
    const s = msg.session;
    if (s.replay) {
      if (this.sessionKey === null) this.fromReplay = true;
      if (!this.fromReplay) { this.held = true; this.heldCam = msg.cam; return false; }
    } else if (this.fromReplay) {
      this.fromReplay = false;
      this.resetSession();
    }
    if (this.held) this.resume(msg);
    msg.t -= this.pausedMs;

    const t = msg.t;
    const key = `${s.index}|${s.kind}`;

    // Session change: index/type changed, the session clock jumped backwards, or most cars' lap counts went down.
    let changed = this.sessionKey !== null && this.sessionKey !== key;
    if (!changed && this.lastClock !== null && s.clock + 5000 < this.lastClock) changed = true;
    if (!changed && this.lastLive && msg.cars.length > 1) {
      let down = 0;
      for (const c of msg.cars) {
        const m = this.cars.get(c.i);
        if (m && c.lap < m.lap) down++;
      }
      if (down > msg.cars.length / 2) changed = true;
    }
    if (changed || this.sessionKey === null) {
      const fresh = this.sessionKey !== null;
      this.resetSession();
      this.sessionKey = key;
      if (fresh) this.emit('event', { kind: 'session', session: this.sessionInfo(s) });
    }
    this.lastClock = s.clock;
    if (msg.jump) this.skipped();

    const isRace = s.kind === 3;
    if (isRace && s.started && !this.started) this.captureGrid(msg.cars);
    this.started = s.started;

    for (const c of msg.cars) this.updateCar(c, t, s);

    this.rows = this.order(msg, isRace);
    this.classes = this.groups();
    for (const g of this.classes) g.forEach((r, k) => { r.cplace = k + 1; });
    if (isRace) this.raceGaps();
    else this.bestLapGaps();

    if (isRace && s.started) {
      this.detectOvertakes(t);
      this.detectBattles(t);
    }

    if (this.flag !== null && this.flag !== s.flag) {
      this.emit('event', { kind: 'flag', flag: s.flag, note: clean(s.flagNote), car: s.flagCar >= 0 ? this.label(s.flagCar) : null });
    }
    this.flag = s.flag;

    for (const g of isRace ? this.classes : []) {
      const w = g[0];
      if (!w?.fin || this.winners.has(w.cls)) continue;
      this.winners.add(w.cls);
      this.emit('event', { kind: 'winner', cls: this.classes.length > 1 ? w.cls : '', car: this.label(w.i), podium: g.slice(0, 3).map((r) => this.label(r.i)) });
    }

    this.lastLive = msg;
    return true;
  }

  /** Back from a replay. Offline the race stood still meanwhile; online it went on without us. */
  resume(msg) {
    this.held = false;
    const before = this.lastLive;
    if (!before) return;
    const away = Math.max(0, msg.t - this.pausedMs - before.t);
    const raced = Number.isFinite(msg.session.clock) && Number.isFinite(before.session.clock) ? msg.session.clock - before.session.clock : away;
    const missed = Math.min(away, Math.max(0, raced));
    this.pausedMs += away - missed;
    if (missed < 1000) return;
    msg.missedMs = missed;
    for (const c of msg.cars) {
      const m = this.cars.get(c.i);
      if (!m) continue;
      m.confirmedPos = 0; // passes we didn't see aren't announced
      m.pendingPos = 0;
      m.pitUnsure = m.inPit || c.pit; // neither are pit stops we can't time
    }
    this.battles.clear();
  }

  /** Someone moved the slider of a replay: what changed in between isn't news, and gaps are timed afresh. */
  skipped() {
    for (const m of this.cars.values()) {
      m.confirmedPos = 0;
      m.pendingPos = 0;
      m.lastCp = null;
      m.seen = false; // laps done in between aren't announced as fastest laps
      m.pitUnsure = true;
    }
    this.battles.clear();
  }

  // ------------------------------------------------------------------ per car memory

  carMem(i) {
    let m = this.cars.get(i);
    if (!m) {
      m = {
        seen: false, lap: 0, best: 0, progress: 0, lastCp: null, lastT: 0,
        cross: new Map(), off: false, inPit: false, pitEnter: 0, boxStart: 0, boxMs: 0, pitCount: 0, stintLap: 0,
        confirmedPos: 0, pendingPos: 0, pendingSince: 0, gridPos: 0, laps: [], lastSec: 0, frozen: null,
      };
      this.cars.set(i, m);
    }
    return m;
  }

  updateCar(c, t, s) {
    const m = this.carMem(c.i);
    const isRace = s.kind === 3;

    // Absolute progress in laps. On the grid, cars sit just behind the line with lap 0.
    let progress = c.lap + c.spl;
    if (c.prog !== undefined) progress = c.prog; // replay files say it outright (replay.js)
    else if (isRace && c.lap === 0 && (c.grid ?? (c.spl > 0.5 && !m.off))) progress = c.spl - 1;
    if (isRace && s.started && c.spl <= 0.5) m.off = true; // past the line: from here on lap 0 is a lap like any other

    // Checkpoint crossings for live gaps (interpolated when several are crossed between frames).
    const cp = Math.floor(progress * CHECKPOINTS);
    if (m.lastCp === null || cp < m.lastCp - 2 || cp - m.lastCp > CHECKPOINTS / 2) {
      // first sight, teleport to pits, or a jump we can't trust: start timing again from here
      m.cross.clear();
      m.cross.set(cp, t);
      m.lastCp = cp;
    } else if (cp > m.lastCp) {
      // Crossing time from where the car really was on both frames, not just which frame saw it:
      // frames arrive every ~100 ms, and gaps need to be better than that.
      const p0 = m.progress, dp = progress - p0;
      for (let k = m.lastCp + 1; k <= cp; k++) {
        const f = dp > 0 ? Math.min(1, Math.max(0, (k / CHECKPOINTS - p0) / dp)) : 1;
        m.cross.set(k, m.lastT + (t - m.lastT) * f);
      }
      for (const k of m.cross.keys()) {
        if (k < cp - KEEP_LAPS * CHECKPOINTS) m.cross.delete(k);
        else break;
      }
      m.lastCp = cp;
    }
    // a tiny step backwards (spline jitter) keeps the last checkpoint
    m.lastT = t;
    m.progress = progress;

    // Laps completed: keep a short history for the driver card.
    if (m.seen && c.lap > m.lap && c.last > 0) {
      m.laps.push({ lap: c.lap, ms: c.last, ok: c.lastOk, sectors: c.lastSplits });
      if (m.laps.length > 6) m.laps.shift();
    }

    // Sector just completed: overall best sector check.
    if (m.seen && c.sec !== m.lastSec) {
      const done = c.sec > m.lastSec ? m.lastSec : null; // wrapping to 0 is handled by the lap entry
      if (done !== null) {
        this.noteSector(this.classOf(c.i), done, c.splits[done]);
      }
    }
    m.lastSec = c.sec;

    // Pit lane.
    if (c.pit && !m.inPit) {
      m.inPit = true;
      m.pitEnter = t;
      m.boxMs = 0;
      m.boxStart = 0;
    }
    if (m.inPit) {
      if (c.box && !m.boxStart) m.boxStart = t;
      if (!c.box && m.boxStart) { m.boxMs += t - m.boxStart; m.boxStart = 0; }
    }
    if (!c.pit && m.inPit) {
      m.inPit = false;
      if (m.boxStart) { m.boxMs += t - m.boxStart; m.boxStart = 0; }
      if (m.seen && isRace && s.started) {
        m.pitCount++;
        m.stintLap = c.lap;
        if (!m.pitUnsure) this.emit('event', { kind: 'pit', car: this.label(c.i), laneMs: t - m.pitEnter, boxMs: m.boxMs, stops: m.pitCount });
      }
      m.pitUnsure = false;
    }

    // Best laps.
    const cls = this.classOf(c.i);
    const record = this.classBest.get(cls);
    if (c.best > 0 && (m.best === 0 || c.best < m.best)) {
      if (m.seen && (!record || c.best < record.ms)) {
        this.emit('event', {
          kind: 'fastest',
          cls: this.multiClass ? cls : '',
          car: this.label(c.i),
          ms: c.best,
          prevMs: record?.ms || null,
          prevCar: record ? this.label(record.i) : null,
          sectors: c.last === c.best ? c.lastSplits : (this.meta.get(c.i)?.bestLapSplits || []),
          session: s.kind,
        });
      }
      m.best = c.best;
    }
    if (c.best > 0 && (!record || c.best < record.ms)) this.classBest.set(cls, { ms: c.best, i: c.i });
    if (c.best > 0 && (this.sessionBest === 0 || c.best < this.sessionBest)) {
      this.sessionBest = c.best;
      this.sessionBestCar = c.i;
    }

    m.lap = c.lap;
    m.seen = true;
  }

  captureGrid(cars) {
    for (const c of cars) this.carMem(c.i).gridPos = c.start ?? c.pos; // replay files know the real grid (replay.js)
  }

  // ------------------------------------------------------------------ order and gaps

  order(msg, isRace) {
    const live = msg.cars.filter((c) => c.con || c.fin || c.lap > 0);
    if (isRace) {
      live.sort((a, b) => a.pos - b.pos);
    } else {
      live.sort((a, b) => {
        if (a.best > 0 && b.best > 0) return a.best - b.best;
        if (a.best > 0) return -1;
        if (b.best > 0) return 1;
        return a.pos - b.pos;
      });
    }
    return live.map((c, k) => ({ ...c, place: k + 1, cls: this.classOf(c.i) }));
  }

  gapBetween(me, other) {
    const a = this.cars.get(me.i);
    const b = this.cars.get(other.i);
    if (!a || !b) return null;
    const laps = Math.floor(b.progress - a.progress);
    if (laps >= 1) return { laps };
    const ta = a.cross.get(a.lastCp);
    const tb = b.cross.get(a.lastCp);
    if (ta === undefined || tb === undefined) return null;
    return { s: Math.max(0, (ta - tb) / 1000) };
  }

  /** gap and int: to the leader and the car ahead in the whole field. cgap and cint: the same within the class. */
  raceGaps() {
    const pair = (list, k) => (k === 0 ? [null, null] : [this.gapBetween(list[k], list[0]), this.gapBetween(list[k], list[k - 1])]);
    const set = (list, gap, int) => list.forEach((r, k) => { [r[gap], r[int]] = pair(list, k); });
    set(this.rows, 'gap', 'int');
    for (const g of this.classes) set(g, 'cgap', 'cint');
    for (const r of this.rows) {
      if (!r.fin) continue;
      const m = this.cars.get(r.i);
      if (m.frozen) Object.assign(r, m.frozen); // the gap at the flag is the result
      else m.frozen = { gap: r.gap, int: r.int, cgap: r.cgap, cint: r.cint };
    }
  }

  bestLapGaps() {
    const diff = (r, o) => (o && r !== o && r.best > 0 && o.best > 0 ? { s: (r.best - o.best) / 1000 } : null);
    const set = (list, gap, int) => list.forEach((r, k) => { r[gap] = diff(r, list[0]); r[int] = r[gap] && diff(r, list[k - 1]); });
    set(this.rows, 'gap', 'int');
    for (const g of this.classes) set(g, 'cgap', 'cint');
  }

  // ------------------------------------------------------------------ race events

  detectOvertakes(t) {
    // positions are those within the class: a prototype lapping a GT car is no overtake
    for (const list of this.classes) for (const r of list) {
      const m = this.cars.get(r.i);
      if (!m.confirmedPos) { m.confirmedPos = r.cplace; continue; }
      if (r.cplace === m.confirmedPos) { m.pendingPos = 0; continue; }
      if (m.pendingPos !== r.cplace) { m.pendingPos = r.cplace; m.pendingSince = t; continue; }
      if (t - m.pendingSince < OVERTAKE_CONFIRM) continue;

      const from = m.confirmedPos;
      m.confirmedPos = r.cplace;
      m.pendingPos = 0;
      const victim = list[r.cplace]; // the car now right behind
      if (r.cplace < from && !r.pit && victim && !victim.pit && r.lap > 0) {
        const ev = { kind: 'overtake', car: this.label(r.i), victim: this.label(victim.i), cls: this.multiClass ? r.cls : '', pos: r.cplace, from, at: t };
        this.recentOvertakes.push(ev);
        if (this.recentOvertakes.length > 10) this.recentOvertakes.shift();
        this.emit('event', ev);
      }
    }
  }

  detectBattles(t) {
    const live = new Set();
    for (const list of this.classes) for (let k = 1; k < list.length; k++) {
      const b = list[k];
      const a = list[k - 1];
      if (!b.cint || b.cint.s === undefined || b.cint.s > BATTLE_GAP || a.pit || b.pit || a.fin || b.fin) continue;
      const key = `${a.i}-${b.i}`;
      live.add(key);
      let st = this.battles.get(key);
      if (!st) { st = { since: t }; this.battles.set(key, st); }
      st.pos = a.cplace;
      st.cls = this.multiClass ? a.cls : '';
      st.a = a.i;
      st.b = b.i;
      st.gap = b.cint.s;
      // announcement memory survives the pair briefly dropping out of range, so a battle hovering
      // around 1.0 s doesn't fire again and again
      const said = this.battleAnnounced.get(key) ?? -Infinity;
      if (t - st.since >= BATTLE_HOLD && t - said > BATTLE_REANNOUNCE) {
        this.battleAnnounced.set(key, t);
        this.emit('event', { kind: 'battle', cls: st.cls, pos: a.cplace, a: this.label(a.i), b: this.label(b.i), gap: b.cint.s });
      }
    }
    for (const key of [...this.battles.keys()]) if (!live.has(key)) this.battles.delete(key);
  }

  activeBattles(t) {
    return [...this.battles.values()]
      .filter((b) => t - b.since >= BATTLE_HOLD)
      .sort((x, y) => x.pos - y.pos)
      .map((b) => ({ pos: b.pos, cls: b.cls, a: b.a, b: b.b, gap: b.gap }));
  }

  // ------------------------------------------------------------------ output

  label(i) {
    const m = this.meta.get(i) || {};
    const name = clean(m.name) || `Car ${i + 1}`;
    return { i, name, code: driverCode(name), number: this.sharedNumber ? '' : clean(String(m.number ?? '')), team: clean(m.team), nation: clean(m.nation) };
  }

  sessionInfo(s) {
    return {
      ...s,
      label: SessionKind[s.kind] || 'SESSION',
      currentLap: s.kind === 3 ? Math.min(s.laps || Infinity, (this.rows[0]?.lap ?? 0) + 1) : null,
    };
  }

  sectorState(v, k, personal, cls) {
    if (!(v > 0)) return null;
    const best = this.sectorBest.get(cls)?.[k];
    if (best && v <= best) return 'p';
    if (personal && personal[k] > 0 && v <= personal[k]) return 'g';
    return 'y';
  }

  snapshot() {
    const live = this.lastLive;
    if (!live) return null;
    const isRace = live.session.kind === 3;
    const rows = this.rows.map((r) => {
      const m = this.cars.get(r.i);
      const meta = this.meta.get(r.i) || {};
      const personal = meta.bestSplits || [];
      const nSec = Math.max(this.track?.splits?.length || 0, r.splits.length, 1);
      const sectors = [];
      for (let k = 0; k < nSec; k++) {
        const done = k < r.sec;
        const v = done ? r.splits[k] : 0;
        sectors.push({ ms: v || 0, c: done ? this.sectorState(v, k, personal, r.cls) : null, live: k === r.sec });
      }
      return {
        ...this.label(r.i),
        place: r.place,
        cls: r.cls,
        cplace: r.cplace,
        cgap: r.cgap ?? null,
        cint: r.cint ?? null,
        car: clean(meta.car),
        brand: clean(meta.brand),
        tyre: clean(meta.tyre),
        best: r.best,
        last: r.last,
        lastOk: r.lastOk,
        lapMs: r.lt,
        lap: r.lap,
        gap: r.gap ?? null,
        int: r.int ?? null,
        pit: r.pit,
        box: r.box,
        pitCount: m.pitCount,
        stintLaps: isRace ? Math.max(0, r.lap - m.stintLap) : null,
        pitMs: m.inPit ? live.t - m.pitEnter : null,
        sectors,
        laps: m.laps,
        spl: r.spl,
        x: r.x,
        z: r.z,
        spd: r.spd,
        fin: r.fin,
        out: !r.con,
        ret: r.ret,
        fastest: r.i === this.classBest.get(r.cls)?.i,
        gained: isRace && m.gridPos ? m.gridPos - r.place : null,
        grid: m.gridPos || null,
      };
    });
    return {
      type: 'state',
      game: live.game || 'ac',
      classes: this.multiClass ? this.classes.map((g) => g[0].cls) : [],
      t: live.t,
      server: this.server,
      track: this.track ? { name: this.track.name, layout: this.track.layout, lengthM: this.track.lengthM } : null,
      session: this.sessionInfo(live.session),
      held: this.held,
      weather: live.weather,
      focus: live.focus,
      cam: (this.held && this.heldCam) || live.cam || null,
      rows,
      battles: this.activeBattles(live.t),
      sessionBest: this.sessionBest ? { ms: this.sessionBest, car: this.label(this.sessionBestCar) } : null,
      bridgeError: live.err || null,
    };
  }
}

// Names come from online entry lists that players control, and overlays render them as HTML (OBS and the
// in-game browser), so markup characters are dropped at the source.
export function clean(s) {
  return String(s ?? '').replace(/[<>&"'`]/g, '').trim().slice(0, 64);
}

// "Kabir Solanki" -> "SOL", "Neel S V" -> "NEE", "Milo" -> "MIL"
export function driverCode(name) {
  const parts = name.replace(/\(.*?\)/g, '').trim().split(/\s+/).filter(Boolean);
  const pick = [...parts].reverse().find((p) => p.replace(/[^A-Za-z]/g, '').length >= 3) || parts[0] || 'CAR';
  return pick.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase().padEnd(3, '-');
}

/** "#27 " in front of a name, or nothing when the car has no number of its own. */
export function numTag(d) {
  return d?.number ? `#${d.number} ` : '';
}
