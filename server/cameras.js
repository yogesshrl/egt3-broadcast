// Camera director: decides which car and which camera are on air. Pure logic (state in, shots out), unit-tested.
//
// Two switches that work on their own or together:
//   auto driver  picks the car   (the story: start, incidents, overtakes, battles, flying laps, the finish, or a tour of the field)
//   auto camera  picks the angle (varied, and suited to the story)
// A manual choice always wins: that half of the automation waits HOLD_MS, or until "back to automatic".
// The same happens when the operator uses AC's own camera or driver keys.

export const HOLD_MS = 30000;

/** Every camera, in the order the panel shows them. `auto`: used by the automatic camera unless switched off. */
export const SHOTS = [
  { id: 'tv', label: 'TV', auto: true },
  { id: 'heli', label: 'HELICOPTER', auto: true },
  { id: 'drone', label: 'DRONE', auto: true },
  { id: 'chase', label: 'CHASE', auto: true },
  { id: 'far', label: 'CHASE FAR', auto: false },
  { id: 'lookback', label: 'LOOK BACK', auto: true },
  { id: 'cockpit', label: 'COCKPIT', auto: true },
  { id: 'bonnet', label: 'BONNET', auto: true },
  { id: 'bumper', label: 'BUMPER', auto: false },
  { id: 'dash', label: 'DASH', auto: false },
  { id: 'car', label: 'F6 CAR', auto: false },
  { id: 'orbit', label: 'GRID ORBIT', auto: true },
  { id: 'free', label: 'FREE', auto: false, manual: true },
];
const SHOT = new Map(SHOTS.map((s) => [s.id, s]));
export const DEFAULT_AUTO_SHOTS = SHOTS.filter((s) => s.auto).map((s) => s.id);

// shortest and longest time on one shot, ms
export const PACE = { calm: [14000, 34000], normal: [9000, 22000], fast: [6000, 14000] };
const URGENT_MIN = 3000; // even an incident lets the current shot breathe this long
const URGENT = new Set(['incident', 'overtake', 'finish', 'winner', 'start', 'fastest']); // gone if we wait: these may cut a shot short

// how well each camera suits each kind of story
const MIX = {
  grid: { orbit: 5, tv: 1, heli: 1 },
  start: { heli: 4, tv: 3 },
  finish: { tv: 1 },
  winner: { tv: 3, heli: 2, drone: 2, chase: 1 },
  incident: { tv: 4, heli: 3, chase: 1, drone: 1 },
  overtake: { tv: 4, lookback: 3, heli: 2, chase: 1, drone: 1 },
  battle: { tv: 4, heli: 3, lookback: 3, chase: 2, bonnet: 2, drone: 2, cockpit: 1.5, bumper: 1, dash: 1, far: 1, car: 1 },
  flying: { tv: 4, cockpit: 2, bonnet: 2, heli: 1, chase: 1, drone: 1, bumper: 1, dash: 1, far: 1, car: 1 },
  fastest: { tv: 3, chase: 2, cockpit: 1, bonnet: 1, heli: 1 },
  pit: { tv: 3, heli: 2, chase: 2, far: 1 },
  tour: { tv: 5, heli: 2, drone: 2, chase: 2, cockpit: 1.5, bonnet: 1.5, bumper: 1, dash: 1, far: 1, car: 1 },
};

const family = (shot) => String(shot || '').split(':')[0];
const label = (shot) => {
  const [f, n] = String(shot || '').split(':');
  const s = SHOT.get(f);
  return s ? `${s.label}${n !== undefined && Number(n) > 0 ? ` ${Number(n) + 1}` : ''}` : '';
};
// same rule as splitName in overlay/feed.js: "Manish S V" stays whole, initials are no surname
const surname = (r) => {
  const name = (r?.name || '').replace(/\(.*?\)/g, '').trim();
  const tail = name.split(/\s+/).pop() || '';
  return (tail.replace(/[^\p{L}]/gu, '').length < 3 ? name : tail).toUpperCase();
};

/** A shot name from outside (panel, AC app): returns it if it is one of ours, else null. Also takes AC camera numbers. */
export function parseShot(v) {
  if (Number.isInteger(v)) return { 0: 'cockpit', 1: 'car:0', 2: 'chase', 3: 'tv:0', 4: 'heli', 6: 'free' }[v] || null;
  if (typeof v !== 'string' || !/^[a-z]+(:\d{1,2})?$/.test(v)) return null;
  const f = family(v);
  if (!SHOT.has(f)) return null;
  if (f === 'tv' || f === 'car') return v.includes(':') ? v : `${v}:0`;
  return f;
}

/** Settings from the panel, checked. Unknown or broken values are left out. */
export function cleanCamSettings(patch) {
  const out = {};
  if (typeof patch.autoDirector === 'boolean') out.autoDirector = patch.autoDirector;
  if (typeof patch.autoCamera === 'boolean') out.autoCamera = patch.autoCamera;
  if (typeof patch.camIncidents === 'boolean') out.camIncidents = patch.camIncidents;
  if (typeof patch.camKeys === 'boolean') out.camKeys = patch.camKeys;
  if (Object.hasOwn(PACE, patch.camPace)) out.camPace = patch.camPace;
  if (Array.isArray(patch.camShots)) out.camShots = [...new Set(patch.camShots.filter((s) => SHOT.has(s) && !SHOT.get(s).manual))];
  return out;
}

export class CameraDirector {
  /** send({ shot, car }): put it on air, null keeps what is on. ui: the shared settings object. */
  constructor({ ui, send, now = Date.now, random = Math.random }) {
    this.ui = ui;
    this.send = send;
    this.now = now;
    this.random = random;
    this.reset();
  }

  reset() {
    this.cur = null;             // { car, shot, kind, key, reason, since, storySince }
    this.holdCar = 0;            // automatic driver waits until then
    this.holdShot = 0;
    this.expect = null;          // { car, shot, at, carOk, shotOk }: what AC should be showing
    this.offSince = { car: 0, shot: 0 };
    this.failed = new Map();     // shot family -> times AC didn't switch to it
    this.seen = new Map();       // car -> when it was last on air
    this.moments = [];           // { kind, car, rival, at, until, score, reason }
    this.startedAt = 0;
    this.started = null;
    this.tvSet = 0;
  }

  // ------------------------------------------------------------------ what happens in the race

  onEvent(ev) {
    const t = this.now();
    if (ev.kind === 'session') {
      const { holdCar, holdShot, tvSet } = this;
      this.reset();
      Object.assign(this, { holdCar, holdShot, tvSet });
    } else if (ev.kind === 'overtake') {
      this.moment({ kind: 'overtake', car: ev.car.i, rival: ev.victim.i, until: t + 7000, score: 80 + (ev.pos <= 3 ? 8 : 0), reason: `passed ${surname(ev.victim)} for ${ev.cls ? `${ev.cls} ` : ''}P${ev.pos}` });
    } else if (ev.kind === 'fastest') {
      this.moment({ kind: 'fastest', car: ev.car.i, until: t + 8000, score: ev.session === 3 ? 60 : 84, reason: ev.session === 2 ? 'provisional pole' : 'fastest lap' });
    } else if (ev.kind === 'winner') {
      this.moment({ kind: 'winner', car: ev.car.i, until: t + 9000, score: 97, reason: 'race winner' });
    }
  }

  onIncident(inc) {
    if (!this.ui.camIncidents) return;
    const text = { contact: 'contact', wall: 'hit the wall', spin: 'spin', stopped: 'stopped on track' }[inc.kind];
    if (!text) return;
    const hard = inc.kind === 'spin' || inc.kind === 'stopped' || (inc.speed || 0) >= 20;
    this.moment({ kind: 'incident', car: inc.cars[0], rival: inc.cars[1], until: this.now() + 9000, score: hard ? 92 : 78, reason: text });
  }

  moment(m) {
    m.at = this.now();
    this.moments = this.moments.filter((x) => x.until > m.at && !(x.car === m.car && x.kind === m.kind));
    this.moments.push(m);
  }

  // ------------------------------------------------------------------ the operator

  manualCar(car) {
    const t = this.now();
    if (this.ui.autoDirector) this.holdCar = t + HOLD_MS;
    this.air({ car, shot: null, kind: 'manual', key: `car${car}`, reason: 'your choice' }, t);
  }

  manualShot(shot) {
    const t = this.now();
    if (this.ui.autoCamera) this.holdShot = t + HOLD_MS;
    if (family(shot) === 'tv') this.tvSet = Number(shot.split(':')[1]) || 0;
    this.failed.delete(family(shot));
    this.air({ car: null, shot, kind: this.cur?.kind || 'manual', key: this.cur?.key || 'manual', reason: this.cur?.reason || 'your choice' }, t);
  }

  /** The car one place ahead (-1) or behind (+1) of the one on air. */
  step(state, d) {
    const list = (state?.rows || []).filter((r) => !r.out);
    if (!list.length) return;
    const k = list.findIndex((r) => r.i === state.focus);
    this.manualCar(list[k < 0 ? 0 : (k + d + list.length) % list.length].i);
  }

  resume() {
    this.holdCar = 0;
    this.holdShot = 0;
    if (this.cur) this.cur.since = 0; // pick a new shot right away
  }

  // ------------------------------------------------------------------ choosing the car

  /** Everything worth showing right now, best first. */
  stories(state) {
    const t = this.now();
    const s = state.session;
    const rows = state.rows;
    const byCar = new Map(rows.map((r) => [r.i, r]));
    const usable = (r) => r && !r.out && !r.ret;
    const racing = (r) => usable(r) && !r.pit && !r.fin;
    const front = (r) => 1 - (r.place - 1) / Math.max(1, rows.length); // 1 for the leader, towards 0 at the back
    const list = [];
    const add = (o) => list.push({ key: `${o.kind}${o.car}`, ...o });
    // cars that were on air recently make way for the others
    const unseen = (i) => Math.min(1, (t - (this.seen.get(i) ?? t - 180000)) / 180000);

    for (const m of this.moments) {
      const r = byCar.get(m.car);
      if (m.until > t && usable(r) && (!r.pit || m.kind === 'incident')) add({ ...m, reason: m.reason });
    }

    if (s.kind === 3) {
      const leader = rows[0];
      if (!s.started) {
        const soon = s.toStart > 0 && s.toStart < 12000;
        for (const r of rows) {
          if (!usable(r)) continue;
          if (soon) { if (r.place === 1) add({ kind: 'start', car: r.i, score: 95, reason: 'race start' }); } else add({ kind: 'grid', car: r.i, score: 40 + 12 * front(r) + 25 * unseen(r.i), reason: `P${r.place} on the grid` });
        }
        return list.sort((a, b) => b.score - a.score);
      }
      if (this.startedAt && t - this.startedAt < 20000 && usable(leader)) add({ kind: 'start', car: leader.i, score: 85, reason: 'race start' });

      const lastLap = s.timed ? s.timeLeft <= 0 : s.laps > 0 && leader.lap >= s.laps - 1;
      if (racing(leader) && lastLap && leader.spl > 0.8) add({ kind: 'finish', car: leader.i, score: 100, reason: 'final corners' });
      if (leader.fin) {
        const next = rows.find((r) => racing(r));
        if (next && next.spl > 0.85) add({ kind: 'finish', car: next.i, score: 86, reason: `finishing P${next.place}` });
      }

      for (const b of state.battles) {
        const a = byCar.get(b.a), c = byCar.get(b.b);
        if (!racing(a) || !racing(c)) continue;
        const key = `battle${b.a}-${b.b}`;
        // a fight that has had its time makes room for the next one
        const tired = this.cur?.key === key ? Math.max(0, (t - this.cur.storySince - 30000) / 1500) : 0;
        add({ kind: 'battle', key, car: b.b, rival: b.a, score: 52 + (1 - Math.min(1, b.gap)) * 10 + 14 * front(a) + 8 * unseen(b.b) - Math.min(40, tired), reason: `battle for ${b.cls ? `${b.cls} ` : ''}P${b.pos}` });
      }
      for (const r of rows) {
        if (usable(r) && r.pit && r.place <= 6 && r.pitMs !== null && r.pitMs < 40000 && !r.fin) add({ kind: 'pit', car: r.i, score: 48 + 4 * front(r), reason: 'pit stop' });
      }
    } else {
      for (const r of rows) {
        if (!racing(r) || !(r.lapMs > 0) || r.spd < 30) continue;
        const colours = r.sectors.map((x) => x.c).filter(Boolean);
        const purple = colours.includes('p'), green = colours.includes('g');
        if (purple || green) add({ kind: 'flying', car: r.i, score: (purple ? 66 : 56) + 12 * r.spl, reason: purple ? 'fastest sector, flying lap' : 'improving' });
      }
    }

    for (const r of rows) {
      if (racing(r) || (rows[0].fin && usable(r) && !r.pit)) add({ kind: 'tour', car: r.i, score: 12 + 10 * front(r) + 20 * unseen(r.i) + (r.spd > 30 ? 5 : 0), reason: r.place === 1 && s.kind === 3 ? 'leader' : `running P${r.place}` });
    }
    return list.sort((a, b) => b.score - a.score);
  }

  // ------------------------------------------------------------------ choosing the camera

  /** Cameras the automatic camera may use here. */
  pool(cam) {
    const on = new Set(this.ui.camShots || DEFAULT_AUTO_SHOTS);
    return SHOTS.filter((s) => !s.manual && on.has(s.id) && this.available(s.id, cam)).map((s) => s.id);
  }

  available(id, cam) {
    if ((this.failed.get(id) || 0) >= 2) return false;
    if (!cam) return true;
    if (Array.isArray(cam.only) && !cam.only.includes(id)) return false; // a game with fewer cameras
    if (id === 'tv') return cam.sets > 0;
    if (id === 'car') return cam.carCams > 0;
    if (id === 'free') return cam.free !== false;
    return true;
  }

  pickShot(story, state, notFamily) {
    const cam = state.cam;
    const pool = this.pool(cam);
    const mix = MIX[story.kind] || MIX.tour;
    const followed = this.followedClosely(story, state);
    let options = pool.filter((id) => mix[id] && (id !== 'lookback' || followed));
    if (!options.length) options = pool.filter((id) => id !== 'lookback' && id !== 'orbit');
    if (!options.length) options = [this.available('tv', cam) ? 'tv' : 'chase'];
    if (options.length > 1) options = options.filter((id) => id !== notFamily);
    let left = this.random() * options.reduce((n, id) => n + (mix[id] || 1), 0);
    let id = options[options.length - 1];
    for (const o of options) { left -= mix[o] || 1; if (left < 0) { id = o; break; } }
    if (id === 'tv') return `tv:${cam && this.tvSet >= cam.sets ? 0 : this.tvSet}`;
    if (id === 'car') return `car:${Math.floor(this.random() * Math.max(1, cam?.carCams || 1))}`;
    return id;
  }

  /** Looking back only makes sense with someone there: the car that would carry the camera, or null. */
  followedClosely(story, state) {
    const lead = story.kind === 'battle' ? story.rival : story.car;
    const k = state.rows.findIndex((r) => r.i === lead);
    const behind = state.rows[k + 1];
    if (story.kind === 'battle' || story.kind === 'overtake') return behind && !behind.pit ? lead : null;
    return behind && !behind.pit && behind.int?.s !== undefined && behind.int.s < 1.2 ? lead : null;
  }

  // ------------------------------------------------------------------ on air

  air(o, t = this.now()) {
    const same = this.cur && this.cur.key === o.key;
    const car = o.car ?? this.cur?.car ?? null;
    const shot = o.shot ?? this.cur?.shot ?? null;
    this.cur = { ...o, car, shot, since: t, storySince: same ? this.cur.storySince : t };
    const e = this.expect;
    this.expect = {
      car: o.car ?? e?.car ?? null, shot: o.shot ?? e?.shot ?? null, at: t,
      carOk: o.car == null ? e?.carOk ?? false : false, shotOk: o.shot == null ? e?.shotOk ?? false : false,
    };
    this.offSince = { car: 0, shot: 0 };
    this.send({ shot: o.shot ?? null, car: o.car ?? null });
  }

  /** Compare with what AC really shows: did our change take, or did someone use AC's own keys? */
  watch(state, t) {
    const e = this.expect;
    if (!e) return;
    const check = (what, is, want) => {
      if (want === null || is === undefined || is === null) return;
      if (is === want) { e[`${what}Ok`] = true; this.offSince[what] = 0; return; }
      if (!e[`${what}Ok`]) {
        if (t - e.at < 2500) return;
        // never arrived: after two misses the automatic camera stops trying this one
        if (what === 'shot') this.failed.set(family(want), (this.failed.get(family(want)) || 0) + 1);
        e[what] = is;
        e[`${what}Ok`] = true;
        if (this.cur) this.cur[what] = is;
        return;
      }
      if (!this.offSince[what]) { this.offSince[what] = t; return; }
      if (t - this.offSince[what] < 600) return;
      e[what] = is;
      this.offSince[what] = 0;
      // right after our own cut it is AC's doing (a car with fewer F6 cameras, for example), later it is the operator
      if (t - e.at < 2500) { if (this.cur) this.cur[what] = is; return; }
      if (this.cur) Object.assign(this.cur, { [what]: is, since: t }, what === 'car' ? { kind: 'manual', key: `car${is}`, reason: 'your choice', storySince: t } : {});
      if (what === 'car' && this.ui.autoDirector) this.holdCar = t + HOLD_MS;
      if (what === 'shot') {
        if (family(is) === 'tv') this.tvSet = Number(is.split(':')[1]) || 0;
        if (this.ui.autoCamera) this.holdShot = t + HOLD_MS;
      }
    };
    check('car', state.focus >= 0 ? state.focus : null, e.car);
    check('shot', state.cam?.shot, e.shot);
  }

  tick(state) {
    if (!state || !state.rows.length) return;
    const t = this.now();
    const s = state.session;
    if (this.started === false && s.started) this.startedAt = t;
    this.started = s.started;
    if (state.focus >= 0 && !state.held) this.seen.set(state.focus, t);
    // a replay has the camera: AC gives it back afterwards, then the checks start afresh
    if (state.held) { if (this.expect) this.expect.at = t; if (this.cur) this.cur.since = t; return; }
    this.watch(state, t);

    const autoCar = this.ui.autoDirector && t >= this.holdCar;
    const autoShot = this.ui.autoCamera && t >= this.holdShot;
    if (!autoCar && !autoShot) return;

    const [min, max] = PACE[this.ui.camPace] || PACE.normal;
    const cur = this.cur;
    const age = cur ? t - cur.since : Infinity;
    const onAir = state.rows.find((r) => r.i === (state.focus >= 0 ? state.focus : cur?.car));
    const list = this.stories(state);
    const now = cur && list.find((x) => x.key === cur.key);

    if (!autoCar) {
      // only the angle is automatic: change it for whoever is on air
      if (!onAir || age < (cur?.auto ? (min + max) / 2 : min)) return;
      const story = list.find((x) => x.car === onAir.i && x.kind !== 'battle') || { kind: 'tour', car: onAir.i, key: `tour${onAir.i}`, reason: cur?.reason || '' };
      const fight = list.find((x) => x.kind === 'battle' && (x.car === onAir.i || x.rival === onAir.i));
      const kind = fight && story.kind === 'tour' ? 'battle' : story.kind;
      const shot = this.pickShot({ ...story, kind, rival: onAir.i, car: onAir.i }, state, family(state.cam?.shot || cur?.shot));
      this.air({ car: null, shot, kind, key: cur?.key || story.key, reason: fight ? fight.reason : story.reason, auto: true }, t);
      this.cur.car = onAir.i;
      return;
    }

    const best = list[0];
    if (!best) return;
    const score = now ? now.score : 0;
    const lost = !onAir || onAir.out || onAir.ret || (onAir.pit && cur?.kind !== 'pit' && cur?.kind !== 'incident');
    const other = best.key !== cur?.key;
    const cut = !cur
      || (lost && age > 1500 && other)
      || (other && URGENT.has(best.kind) && best.score >= 78 && best.score > score + 4 && age >= Math.min(URGENT_MIN, min))
      || (other && age >= min && best.score > score + 6)
      || age >= max;
    if (!cut) return;

    // the longest shot is up and it's still the best story: another angle, or if the angle is fixed, the next story
    let story = best;
    if (!other && !autoShot && list[1] && best.kind === 'tour') story = list[1];
    if (!other && best.kind === 'tour') story = list.find((x) => x.car !== cur.car) || best;

    const fixed = family(state.cam?.shot || cur?.shot);
    const shot = autoShot ? this.pickShot(story, state, fixed) : null;
    // looking back shows the fight from the car in front
    const back = autoShot ? family(shot) === 'lookback' : fixed === 'lookback';
    const car = back ? this.followedClosely(story, state) ?? story.car : story.car;
    if (story.key === cur?.key && car === state.focus && !shot) { cur.since = t; return; }
    this.air({ car, shot, kind: story.kind, key: story.key, reason: story.reason, auto: true }, t);
  }

  // ------------------------------------------------------------------ for the panel

  status(state) {
    const t = this.now();
    const hold = Math.max(this.ui.autoDirector ? this.holdCar - t : 0, this.ui.autoCamera ? this.holdShot - t : 0, 0);
    const r = state?.rows.find((x) => x.i === state.focus);
    const cam = state?.cam;
    const auto = this.ui.autoDirector || this.ui.autoCamera;
    return {
      ...cam,
      label: label(cam?.shot),
      reason: auto && this.cur && this.cur.reason && this.cur.car === state?.focus ? this.cur.reason : '',
      driver: surname(r),
      hold: Math.ceil(hold / 1000),
      failed: [...this.failed].filter(([, n]) => n >= 2).map(([id]) => id),
    };
  }
}
