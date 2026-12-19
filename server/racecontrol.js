import { numTag } from './timing.js';
// eGT3 Race Control: incidents, steward decisions, penalties, neutralisations (FCY / VSC / safety car),
// messages to drivers, and the classification with penalties applied.
//
// Pure data in / data out like timing.js, so it is tested without AC.
//
// How it stays in sync between several stewards in different places, with no server of our own:
// every steward and every driver runs a CSP script, and they talk through the AC server itself with
// ac.OnlineEvent (see ac-app/EGT3-Broadcast/rc.lua and driver/egt3-race-control.lua). Every change is an
// "op" with an id made by whoever created it (their session ID * 65536 + their own counter). Each hub applies
// ops idempotently, so a steward who issues a penalty applies it straight away and ignores the copy that
// comes back from the server, and every other steward applies the same op once.

// ------------------------------------------------------------------ wire constants (mirrored in the Lua files;
// rc.test.js checks they match)

export const OP = {
  REPORT: 1,          // incident report from a driver script or a steward app
  DECISION: 2,        // steward decision on an incident
  PENALTY: 3,         // penalty issued
  PENALTY_UPDATE: 4,  // penalty served / revoked / converted
  MESSAGE: 6,         // race control text to everyone or one driver
  VOICE: 10,          // voice clip available on the relay
};

export const KIND = {
  1: 'contact', 2: 'wall', 3: 'off', 4: 'spin', 5: 'stopped', 6: 'rejoin', 7: 'speeding', 8: 'yellow-pass', 9: 'manual', 10: 'cut', 11: 'pit-speeding',
};
export const KIND_ID = Object.fromEntries(Object.entries(KIND).map(([k, v]) => [v, Number(k)]));

export const STATUS = { 0: 'new', 1: 'watching', 2: 'investigating', 3: 'no-action', 4: 'penalised', 5: 'racing-incident', 6: 'dismissed' };
export const STATUS_ID = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [v, Number(k)]));

export const PENALTY = { 1: 'warning', 2: 'time', 3: 'drive-through', 4: 'stop-go', 5: 'dsq', 6: 'positions', 7: 'black-white' };
export const PENALTY_ID = Object.fromEntries(Object.entries(PENALTY).map(([k, v]) => [v, Number(k)]));

export const PSTATUS = { 0: 'to-serve', 1: 'served', 2: 'revoked', 3: 'converted', 4: 'applied' };
export const PSTATUS_ID = Object.fromEntries(Object.entries(PSTATUS).map(([k, v]) => [v, Number(k)]));

// Neutralisation states, sent on their own repeating channel so late joiners get the current one.
export const FLAG = {
  0: 'green', 1: 'fcy', 2: 'fcy-ending', 3: 'vsc', 4: 'vsc-ending', 5: 'sc', 6: 'sc-catch', 7: 'sc-passaround',
  8: 'sc-ordering', 9: 'sc-in', 10: 'sc-pace', 11: 'ready-green', 12: 'red',
};
export const FLAG_ID = Object.fromEntries(Object.entries(FLAG).map(([k, v]) => [v, Number(k)]));

export const FLAG_TEXT = {
  green: 'GREEN FLAG', fcy: 'FULL COURSE YELLOW', 'fcy-ending': 'FCY ENDING', vsc: 'VIRTUAL SAFETY CAR', 'vsc-ending': 'VSC ENDING',
  sc: 'SAFETY CAR', 'sc-catch': 'CATCH THE SAFETY CAR', 'sc-passaround': 'LAPPED CARS MAY OVERTAKE', 'sc-ordering': 'CLASS ORDERING',
  'sc-in': 'SAFETY CAR IN THIS LAP', 'sc-pace': 'LEADER SETS THE PACE', 'ready-green': 'READY FOR GREEN', red: 'RED FLAG',
};

// states where positions are frozen, so a pass is an incident
const NO_PASSING = new Set(['fcy', 'fcy-ending', 'vsc', 'vsc-ending', 'sc', 'sc-catch', 'sc-in', 'sc-pace', 'red']);

export const DEFAULTS = {
  stewardName: 'Steward',
  fcySpeed: 80,             // km/h limit shown to drivers under FCY
  scSpeed: 100,             // km/h limit under safety car (AC has no physical safety car)
  vscSpeed: 120,
  dtLaps: 3,                // laps allowed to serve a drive-through / stop-go
  sgSeconds: 10,
  convertDT: 25,            // seconds added when a drive-through can't be served (unserved or final laps)
  convertSG: 35,
  mergeMs: 3000,            // reports of the same thing within this window are one incident
  contactMinKmh: 8,         // contacts below this closing speed are ignored
  wallMinKmh: 20,
  trackLimits: { auto: false, warnAt: 3, penaltyEvery: 1, penaltySeconds: 5 },
  hiddenNames: [],          // steward / spectator entries left out of timing and results
  notify: { off: true, cut: true, spin: true, stopped: true, wall: true, contact: true, speeding: true, 'yellow-pass': true },
};

const MAX_INCIDENTS = 400;
const MAX_LOG = 300;

export class RaceControl {
  /**
   * @param {object} o
   * @param {import('./timing.js').RaceState} o.race
   * @param {(type: string, payload: any) => void} o.emit       'changed' | 'log' | 'penalty' | 'decision' | 'flag' | 'message'
   * @param {(op: object) => boolean} o.send                     push an op to the AC network; false when offline
   * @param {(st: object) => boolean} o.sendFlag                 push the neutralisation state (repeating channel)
   * @param {object} o.settings
   */
  constructor({ race, emit = () => {}, send = () => false, sendFlag = () => false, settings = {} }) {
    this.race = race;
    this.emit = emit;
    this.send = send;
    this.sendFlag = sendFlag;
    this.settings = mergeSettings(DEFAULTS, settings);
    this.mySid = 0;
    this.online = false;
    this.seq = 1;
    this.stewards = new Map();   // sid -> { name, seen }
    this.scripts = new Map();    // sid -> { version, seen } drivers running the eGT3 driver script
    this.sids = new Map();       // car index (this PC) -> session ID (same on every PC)
    this.newSession(null);
  }

  newSession(info) {
    this.session = info;
    this.incidents = [];
    this.reportOwner = new Map();   // report id -> incident
    this.penalties = new Map();     // id -> penalty
    this.messages = new Set();      // message ids already shown
    this.log = [];
    this.flag = { state: 'green', speed: 0, since: 0, by: '', id: 0, text: '' };
    this.trackLimits = new Map();   // car index -> count this session
    this.pit = new Map();           // car index -> pit tracking for penalty serving
    this.raceStartT = null;
    this.finish = new Map();        // car index -> finish time (bridge clock)
    this.lastRows = [];
  }

  // ------------------------------------------------------------------ identity

  setIdentity({ mySid, online }) {
    if (Number.isInteger(mySid)) this.mySid = mySid;
    this.online = !!online;
  }

  nextId() {
    return ((this.mySid & 0x7fff) * 65536) + (this.seq++ & 0xffff);
  }

  sidOf(i) {
    return this.sids.has(i) ? this.sids.get(i) : i;
  }

  indexOf(sid) {
    for (const [i, s] of this.sids) if (s === sid) return i;
    return null;
  }

  hidden(i) {
    const name = this.race.meta.get(i)?.name || '';
    return this.settings.hiddenNames.some((n) => n && n.toLowerCase() === name.toLowerCase());
  }

  // ------------------------------------------------------------------ inputs

  /** Live frame from the steward app: keeps session IDs, watches penalties being served, finish times. */
  ingestLive(msg) {
    for (const c of msg.cars) if (Number.isInteger(c.sid)) this.sids.set(c.i, c.sid);
    const s = msg.session;
    if (s.kind === 3 && s.started && this.raceStartT === null) this.raceStartT = msg.t;
    for (const c of msg.cars) {
      if (c.fin && !this.finish.has(c.i)) {
        // finished while a replay was open: the lap clock has been running since the line
        const since = msg.missedMs && c.lt > 0 && c.lt <= msg.missedMs ? c.lt : 0;
        this.finish.set(c.i, msg.t - since);
      }
      this.watchPenalties(c, msg.t);
    }
    this.lastLive = msg;
  }

  /** Overtake event from the timing engine: a pass while positions are frozen is an incident. */
  onOvertake(ev) {
    if (!NO_PASSING.has(this.flag.state)) return;
    this.addLocalReport({ kind: 'yellow-pass', a: ev.car.i, b: ev.victim.i, v1: ev.pos, text: `P${ev.from} to P${ev.pos} under ${FLAG_TEXT[this.flag.state]}` });
  }

  /**
   * Incident seen by this steward's own AC (backup detection, or the only detection offline).
   * Online it goes out to every steward as a report, unless the car runs the driver script (its own report is
   * better: the driver's PC has full physics for that car).
   */
  addLocalReport({ kind, a, b = -1, v1 = 0, v2 = 0, t, text = '' }) {
    if (kind !== 'manual' && kind !== 'yellow-pass' && this.scripts.has(this.sidOf(a)) && this.online) return null;
    const op = {
      op: OP.REPORT, kind: KIND_ID[kind], id: this.nextId(), a, b, v1: Math.round(v1), v2: Math.round(v2),
      t: Math.round(t ?? this.lastLive?.session.clock ?? 0), text: String(text).slice(0, 80),
      fromSid: this.mySid,
    };
    this.apply(op);
    this.publish(op);
    return op.id;
  }

  /** Message that arrived from the AC network (already translated to car indexes by the app). */
  ingestNet(m) {
    if (m.channel === 'flag') return this.applyFlag(m, false);
    if (m.channel === 'hello') {
      if (m.role === 1) this.scripts.set(m.fromSid, { version: m.version, seen: Date.now() });
      if (m.role === 2) this.stewards.set(m.fromSid, { name: m.text || `Steward ${m.fromSid}`, seen: Date.now() });
      this.emit('changed');
      return;
    }
    this.apply(m);
  }

  // ------------------------------------------------------------------ op handling (idempotent)

  apply(m) {
    switch (m.op) {
      case OP.REPORT: return this.applyReport(m);
      case OP.DECISION: return this.applyDecision(m);
      case OP.PENALTY: return this.applyPenalty(m);
      case OP.PENALTY_UPDATE: return this.applyPenaltyUpdate(m);
      case OP.MESSAGE: return this.applyMessage(m);
      case OP.VOICE: return this.applyMessage({ ...m, voice: true });
      default: return null;
    }
  }

  applyReport(m) {
    if (this.reportOwner.has(m.id)) return this.reportOwner.get(m.id);
    const kind = KIND[m.kind] || 'manual';
    if (!Number.isInteger(m.a) || m.a < 0 || this.hidden(m.a)) return null;
    const cars = [m.a];
    if (Number.isInteger(m.b) && m.b >= 0 && m.b !== m.a) cars.push(m.b);
    const speed = kind === 'contact' || kind === 'wall' || kind === 'speeding' ? m.v1 / 10 : null;
    if (kind === 'contact' && speed !== null && speed < this.settings.contactMinKmh) return null;
    if (kind === 'wall' && speed !== null && speed < this.settings.wallMinKmh) return null;

    const report = { id: m.id, from: m.fromSid, kind, cars, speed, v1: m.v1, v2: m.v2, t: m.t, text: m.text || '' };

    // Same contact seen from both cars (and maybe by stewards): one incident.
    const inc = this.incidents.find((x) => x.kind === kind && Math.abs(x.t - m.t) <= this.settings.mergeMs && sameCars(x.cars, cars));
    if (inc) {
      inc.reports.push(report);
      if (speed !== null && (inc.speed === null || speed > inc.speed)) inc.speed = speed;
      this.reportOwner.set(m.id, inc);
      this.emit('changed');
      return inc;
    }

    const lapOf = (i) => this.race.cars.get(i)?.lap ?? null;
    const created = {
      id: m.id, kind, cars, t: m.t, lap: lapOf(m.a), spl: m.v2 ? m.v2 / 10000 : this.splOf(m.a),
      speed, severity: severity(kind, speed), status: 'new', by: '', note: m.text || '', reports: [report],
      flag: this.flag.state, at: Date.now(),
    };
    this.incidents.unshift(created);
    this.reportOwner.set(m.id, created);
    if (this.incidents.length > MAX_INCIDENTS) {
      const gone = this.incidents.pop();
      for (const r of gone.reports) this.reportOwner.delete(r.id);
    }
    if (kind === 'cut' || kind === 'off') this.countTrackLimit(created);
    this.emit('incident', created);
    this.emit('changed');
    return created;
  }

  splOf(i) {
    const c = this.lastLive?.cars.find((x) => x.i === i);
    return c ? c.spl : null;
  }

  countTrackLimit(inc) {
    // off-tracks only count when the lap was actually invalidated (a 'cut'), otherwise a wide moment would count
    if (inc.kind !== 'cut') return;
    const i = inc.cars[0];
    const n = (this.trackLimits.get(i) || 0) + 1;
    this.trackLimits.set(i, n);
    const tl = this.settings.trackLimits;
    if (!tl.auto || !this.isIssuer()) return;
    if (n === tl.warnAt) {
      this.issuePenalty({ car: i, type: 'black-white', reason: `Track limits (${n})`, incident: inc.id });
    } else if (n > tl.warnAt && (n - tl.warnAt) % Math.max(1, tl.penaltyEvery) === 0) {
      this.issuePenalty({ car: i, type: 'time', seconds: tl.penaltySeconds, reason: `Track limits (${n})`, incident: inc.id });
    }
  }

  // Automatic actions (track-limit penalties, conversions) are taken by one steward only, so they aren't
  // issued twice: the one with the lowest session ID that has said hello.
  isIssuer() {
    if (!this.online) return true;
    const ids = [this.mySid, ...[...this.stewards.keys()].filter((sid) => Date.now() - this.stewards.get(sid).seen < 300000)];
    return Math.min(...ids) === this.mySid;
  }

  applyDecision(m) {
    const inc = this.reportOwner.get(m.id);
    const status = STATUS[m.kind];
    if (!inc || !status) return null;
    const by = m.text || this.stewardName(m.fromSid);
    if (inc.status === status && inc.by === by) return inc;
    inc.status = status;
    inc.by = by;
    inc.bySid = m.fromSid;
    this.addLog({ kind: 'decision', text: `${describe(inc, this)}: ${status.replace('-', ' ')}`, by });
    this.emit('decision', inc);
    this.emit('changed');
    return inc;
  }

  applyPenalty(m) {
    if (this.penalties.has(m.id)) return this.penalties.get(m.id);
    const type = PENALTY[m.kind];
    if (!type || !Number.isInteger(m.a) || m.a < 0) return null;
    const car = this.race.cars.get(m.a);
    const p = {
      id: m.id, car: m.a, sid: this.sidOf(m.a), driver: this.race.label(m.a), type, seconds: m.v1 || 0, incident: m.v2 || null,
      reason: m.text || '', status: 'to-serve', issuedLap: car?.lap ?? 0, deadlineLap: (car?.lap ?? 0) + (m.t || this.settings.dtLaps),
      by: this.stewardName(m.fromSid), fromSid: m.fromSid, at: Date.now(), servedAt: null,
    };
    // time penalties, DSQ and position drops go straight onto the classification
    if (type === 'time' || type === 'dsq' || type === 'positions') p.status = 'applied';
    if (type === 'warning' || type === 'black-white') p.status = 'applied';
    // a drive-through or stop-go given too late to serve becomes time
    if ((type === 'drive-through' || type === 'stop-go') && this.lapsLeft() !== null && this.lapsLeft() < 2) {
      p.status = 'converted';
      p.seconds = type === 'drive-through' ? this.settings.convertDT : this.settings.convertSG + p.seconds;
    }
    this.penalties.set(p.id, p);
    const inc = p.incident ? this.reportOwner.get(p.incident) : null;
    if (inc && inc.status !== 'penalised') { inc.status = 'penalised'; inc.by = p.by; }
    this.addLog({ kind: 'penalty', text: `${penaltyText(p)} for ${numTag(p.driver)}${p.driver.name}${p.reason ? `: ${p.reason}` : ''}`, by: p.by });
    this.emit('penalty', p);
    this.emit('changed');
    return p;
  }

  applyPenaltyUpdate(m) {
    const p = this.penalties.get(m.id);
    const status = PSTATUS[m.kind];
    if (!p || !status || p.status === status) return p || null;
    if (status === 'served' && p.status !== 'to-serve') return p;
    p.status = status;
    if (status === 'converted') p.seconds = m.v1 || p.seconds;
    if (status === 'served') p.servedAt = Date.now();
    p.updatedBySid = m.fromSid;
    this.addLog({ kind: 'penalty', text: `${penaltyText(p)} for ${numTag(p.driver)}${p.driver.name}: ${status}`, by: this.stewardName(m.fromSid) });
    this.emit('penalty', p);
    this.emit('changed');
    return p;
  }

  applyMessage(m) {
    if (this.messages.has(m.id)) return null;
    this.messages.add(m.id);
    const to = Number.isInteger(m.a) && m.a >= 0 ? this.race.label(m.a) : null;
    const entry = { kind: m.voice ? 'voice' : 'message', text: m.voice ? 'Voice message' : m.text, to, style: m.kind || 0, by: this.stewardName(m.fromSid), clip: m.voice ? m.text : null };
    this.addLog(entry);
    this.emit('message', entry);
    this.emit('changed');
    return entry;
  }

  applyFlag(m, local) {
    const state = FLAG[m.kind ?? m.state];
    if (!state) return null;
    if (!local && m.id && m.id === this.flag.id) return this.flag;
    const by = m.by || this.stewardName(m.fromSid);
    this.flag = { state, speed: m.v1 ?? m.speed ?? 0, since: Date.now(), by, id: m.id || 0, text: m.text || '' };
    this.addLog({ kind: 'flag', text: FLAG_TEXT[state] + (this.flag.speed ? ` · ${this.flag.speed} km/h` : ''), by });
    this.emit('flag', this.flag);
    this.emit('changed');
    return this.flag;
  }

  // ------------------------------------------------------------------ steward actions (from the panel / hotkeys)

  publish(op) {
    return this.online ? this.send({ ...op, a: op.a ?? -1, b: op.b ?? -1, aSid: op.a >= 0 ? this.sidOf(op.a) : -1, bSid: op.b >= 0 ? this.sidOf(op.b) : -1 }) : false;
  }

  act(a) {
    const me = this.settings.stewardName;
    switch (a.action) {
      case 'decision': {
        const status = STATUS_ID[a.status];
        if (status === undefined) throw new Error('unknown decision');
        const op = { op: OP.DECISION, kind: status, id: a.incident, text: me, fromSid: this.mySid };
        this.apply(op);
        this.publish(op);
        return this.reportOwner.get(a.incident);
      }
      case 'penalty':
        // from the panel the message's own "type" is taken, so the penalty type comes as penaltyType
        return this.issuePenalty({ car: a.car, type: a.penaltyType || a.type, seconds: a.seconds, reason: a.reason, incident: a.incident, laps: a.laps });
      case 'penalty-status': {
        const kind = PSTATUS_ID[a.status];
        if (kind === undefined) throw new Error('unknown penalty status');
        const op = { op: OP.PENALTY_UPDATE, kind, id: a.penalty, v1: a.seconds || 0, fromSid: this.mySid };
        this.apply(op);
        this.publish(op);
        return this.penalties.get(a.penalty);
      }
      case 'flag': {
        const state = FLAG_ID[a.state];
        if (state === undefined) throw new Error('unknown flag state');
        const speed = a.speed ?? defaultSpeed(a.state, this.settings);
        const st = { kind: state, v1: speed, id: this.nextId(), text: (a.text || '').slice(0, 60), by: me };
        this.applyFlag(st, true);
        if (this.online) this.sendFlag({ state, speed, id: st.id, text: st.text });
        return this.flag;
      }
      case 'message': {
        const op = { op: OP.MESSAGE, kind: a.style || 0, id: this.nextId(), a: Number.isInteger(a.car) ? a.car : -1, text: String(a.text || '').slice(0, 80), fromSid: this.mySid };
        if (!op.text) throw new Error('empty message');
        this.apply(op);
        this.publish(op);
        return op;
      }
      case 'voice': {
        const op = { op: OP.VOICE, kind: 0, id: this.nextId(), a: Number.isInteger(a.car) ? a.car : -1, text: String(a.clip).slice(0, 80), fromSid: this.mySid };
        this.apply(op);
        this.publish(op);
        return op;
      }
      case 'stamp':
        return this.addLocalReport({ kind: 'manual', a: a.car, b: Number.isInteger(a.other) ? a.other : -1, text: a.text || 'Marked by steward' });
      default:
        throw new Error(`unknown action ${a.action}`);
    }
  }

  issuePenalty({ car, type, seconds, reason = '', incident = null, laps }) {
    const kind = PENALTY_ID[type];
    if (!kind) throw new Error('unknown penalty type');
    if (!Number.isInteger(car)) throw new Error('pick a car');
    const secs = type === 'stop-go' ? (seconds || this.settings.sgSeconds) : type === 'time' ? (seconds || 5) : type === 'positions' ? (seconds || 1) : 0;
    const op = {
      op: OP.PENALTY, kind, id: this.nextId(), a: car, v1: secs, v2: incident || 0, t: laps || this.settings.dtLaps,
      text: String(reason).slice(0, 80), fromSid: this.mySid,
    };
    const p = this.apply(op);
    this.publish(op);
    return p;
  }

  // ------------------------------------------------------------------ serving penalties

  lapsLeft() {
    const s = this.lastLive?.session;
    if (!s || s.kind !== 3 || s.timed || !s.laps) return null;
    return s.laps - (s.leaderLaps || 0);
  }

  watchPenalties(c, t) {
    const open = [...this.penalties.values()].filter((p) => p.car === c.i && p.status === 'to-serve');
    let st = this.pit.get(c.i);
    if (!st) { st = { inLane: false, stoppedMs: 0, lastT: t, stopped: false, minSpd: Infinity }; this.pit.set(c.i, st); }
    const dt = Math.max(0, t - st.lastT);
    st.lastT = t;
    if (c.pit && !st.inLane) Object.assign(st, { inLane: true, stoppedMs: 0, stopped: false, minSpd: Infinity, enteredAt: Date.now() });
    if (c.pit && st.inLane) {
      if (c.spd < 1) { st.stoppedMs += dt; st.stopped = true; }
      st.minSpd = Math.min(st.minSpd, c.spd);
    }
    if (!c.pit && st.inLane) {
      st.inLane = false;
      for (const p of open) {
        if (st.enteredAt < p.at) continue; // was already in the lane when it was given
        const ok = p.type === 'drive-through' ? !st.stopped : p.type === 'stop-go' ? st.stoppedMs >= p.seconds * 1000 : false;
        if (ok) this.updatePenaltyAuto(p, 'served');
      }
    }
    // not served in time: becomes a time penalty
    if (!c.pit) {
      for (const p of open) {
        if (c.lap >= p.deadlineLap || c.fin) {
          const secs = p.type === 'drive-through' ? this.settings.convertDT : this.settings.convertSG + p.seconds;
          this.updatePenaltyAuto(p, 'converted', secs);
        }
      }
    }
  }

  updatePenaltyAuto(p, status, seconds = 0) {
    if (!this.isIssuer() && status === 'converted') return;
    const op = { op: OP.PENALTY_UPDATE, kind: PSTATUS_ID[status], id: p.id, v1: seconds, fromSid: this.mySid };
    this.apply(op);
    this.publish(op);
  }

  // ------------------------------------------------------------------ results

  /** Final (or provisional) race classification with time penalties, position drops and DSQs applied. */
  classification() {
    const rows = this.race.rows.filter((r) => !this.hidden(r.i));
    const isRace = this.lastLive?.session.kind === 3;
    const list = rows.map((r) => {
      const pens = [...this.penalties.values()].filter((p) => p.car === r.i && p.status !== 'revoked');
      const timePen = pens.filter((p) => p.type === 'time' || p.status === 'converted').reduce((s, p) => s + p.seconds, 0);
      const drop = pens.filter((p) => p.type === 'positions').reduce((s, p) => s + p.seconds, 0);
      const dsq = pens.some((p) => p.type === 'dsq');
      const fin = this.finish.get(r.i);
      const total = isRace && fin && this.raceStartT !== null ? fin - this.raceStartT : null;
      const m = this.race.cars.get(r.i);
      return {
        i: r.i, driver: this.race.label(r.i), car: this.race.meta.get(r.i)?.car || '', laps: r.lap, best: r.best || null,
        progress: m?.progress ?? r.lap, totalMs: total, penaltySec: timePen, drop, dsq, finished: !!r.fin,
        timedMs: total !== null ? total + timePen * 1000 : null, onRoadPlace: r.place,
        penalties: pens.map((p) => ({ type: p.type, seconds: p.seconds, status: p.status, reason: p.reason })),
      };
    });
    if (isRace) {
      list.sort((a, b) => {
        if (a.dsq !== b.dsq) return a.dsq ? 1 : -1;
        if (a.laps !== b.laps) return b.laps - a.laps;
        if (a.timedMs !== null && b.timedMs !== null) return a.timedMs - b.timedMs;
        if (a.timedMs !== null) return -1;
        if (b.timedMs !== null) return 1;
        return b.progress - a.progress;
      });
      // position drops: move the car down after the time sort
      for (const row of [...list].filter((x) => x.drop > 0 && !x.dsq)) {
        const from = list.indexOf(row);
        const lastValid = list.filter((x) => !x.dsq).length - 1;
        list.splice(from, 1);
        list.splice(Math.min(from + row.drop, lastValid), 0, row);
      }
    } else {
      list.sort((a, b) => (a.dsq !== b.dsq ? (a.dsq ? 1 : -1) : (a.best || Infinity) - (b.best || Infinity)));
    }
    const winner = list[0];
    return list.map((row, k) => ({
      ...row,
      place: row.dsq ? 'DSQ' : k + 1,
      gapMs: isRace && winner && row.timedMs !== null && winner.timedMs !== null && row.laps === winner.laps ? row.timedMs - winner.timedMs : null,
      lapsDown: isRace && winner ? winner.laps - row.laps : 0,
      changed: isRace && row.onRoadPlace !== k + 1,
    }));
  }

  resultsCsv() {
    const lines = [['Pos', 'No', 'Driver', 'Team', 'Car', 'Laps', 'Race time', 'Penalty (s)', 'Final time', 'Gap', 'Best lap', 'Penalties'].join(',')];
    for (const r of this.classification()) {
      lines.push([
        r.place, r.driver.number, r.driver.name, r.driver.team, r.car, r.laps, fmtMs(r.totalMs), r.penaltySec || '', fmtMs(r.timedMs),
        r.lapsDown > 0 ? `+${r.lapsDown} lap${r.lapsDown > 1 ? 's' : ''}` : r.gapMs ? `+${(r.gapMs / 1000).toFixed(3)}` : '', fmtMs(r.best),
        r.penalties.map((p) => `${p.type}${p.seconds ? ` ${p.seconds}` : ''} (${p.status})`).join('; '),
      ].map(csv).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }

  // ------------------------------------------------------------------ output

  stewardName(sid) {
    if (sid === this.mySid || sid === undefined || sid === null) return this.settings.stewardName;
    const st = this.stewards.get(sid);
    if (st) return st.name;
    const i = this.indexOf(sid);
    return i !== null ? this.race.label(i).name : 'Race Control';
  }

  addLog(entry) {
    this.log.unshift({ at: Date.now(), clock: this.lastLive?.session.clock ?? null, ...entry });
    if (this.log.length > MAX_LOG) this.log.pop();
    this.emit('log', this.log[0]);
  }

  snapshot() {
    const label = (i) => this.race.label(i);
    return {
      type: 'rc',
      me: { sid: this.mySid, name: this.settings.stewardName, online: this.online },
      flag: this.flag,
      flagText: FLAG_TEXT[this.flag.state],
      incidents: this.incidents.slice(0, 200).map((x) => ({ ...x, drivers: x.cars.map(label), reports: x.reports.length, sources: x.reports.map((r) => r.from) })),
      penalties: [...this.penalties.values()].sort((a, b) => b.at - a.at),
      log: this.log.slice(0, 120),
      stewards: [...this.stewards.entries()].map(([sid, s]) => ({ sid, ...s })),
      scripts: [...this.scripts.keys()],
      trackLimits: Object.fromEntries(this.trackLimits),
      sids: Object.fromEntries(this.sids),
      lapsLeft: this.lapsLeft(),
    };
  }

  // Persisted so an AC crash mid-race doesn't lose the steward's work.
  toJSON() {
    return {
      session: this.session, incidents: this.incidents, penalties: [...this.penalties.values()], log: this.log, flag: this.flag,
      trackLimits: [...this.trackLimits], raceStartT: this.raceStartT, finish: [...this.finish], seq: this.seq,
    };
  }

  restore(saved) {
    this.incidents = saved.incidents || [];
    this.reportOwner = new Map();
    for (const inc of this.incidents) for (const r of inc.reports) this.reportOwner.set(r.id, inc);
    this.penalties = new Map((saved.penalties || []).map((p) => [p.id, p]));
    this.log = saved.log || [];
    this.flag = saved.flag || this.flag;
    this.trackLimits = new Map(saved.trackLimits || []);
    this.raceStartT = saved.raceStartT ?? null;
    this.finish = new Map(saved.finish || []);
    this.seq = Math.max(this.seq, saved.seq || 1);
  }
}

// ------------------------------------------------------------------ helpers

function sameCars(x, y) {
  if (x.length !== y.length) return false;
  return x.every((c) => y.includes(c));
}

function severity(kind, speed) {
  if (kind === 'contact' || kind === 'wall') {
    if (speed === null) return 'unknown';
    return speed >= 40 ? 'heavy' : speed >= 18 ? 'medium' : 'light';
  }
  if (kind === 'stopped' || kind === 'yellow-pass' || kind === 'speeding') return 'medium';
  return 'light';
}

function defaultSpeed(state, s) {
  if (state === 'fcy' || state === 'fcy-ending') return s.fcySpeed;
  if (state === 'vsc' || state === 'vsc-ending') return s.vscSpeed;
  if (state.startsWith('sc') || state === 'ready-green') return s.scSpeed;
  return 0;
}

export function penaltyText(p) {
  switch (p.type) {
    case 'time': return `${p.seconds}s time penalty`;
    case 'drive-through': return p.status === 'converted' ? `Drive-through (now ${p.seconds}s)` : 'Drive-through';
    case 'stop-go': return p.status === 'converted' ? `${p.seconds}s stop-go (now time)` : `${p.seconds}s stop-go`;
    case 'dsq': return 'Disqualified';
    case 'positions': return `${p.seconds} place drop`;
    case 'black-white': return 'Black and white flag';
    default: return 'Warning';
  }
}

export function describe(inc, rc) {
  const names = inc.cars.map((i) => (rc.race.label(i).number ? `#${rc.race.label(i).number}` : rc.race.label(i).code)).join(' vs ');
  return `${inc.kind.toUpperCase()} ${names}${inc.lap !== null && inc.lap !== undefined ? ` lap ${inc.lap + 1}` : ''}`;
}

function mergeSettings(base, over) {
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over || {})) {
    if (!(k in base)) continue;
    if (base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) out[k] = { ...base[k], ...(v || {}) };
    else out[k] = v;
  }
  return out;
}
export { mergeSettings };

function fmtMs(ms) {
  if (!(ms > 0)) return '';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function csv(v) {
  const s = String(v ?? '');
  // also neutralise spreadsheet formulas from player-controlled names
  const safe = /^[=@]|^[+-](?![\d.])/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
