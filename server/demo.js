// Fake AC bridge: simulates an eGT3 Mercedes-AMG GT3 race at a Brands Hatch-sized track so the overlay
// and race control can be built and tested without Assetto Corsa. Speaks the same protocol as the
// EGT3-Broadcast Lua app, and plays the AC server too: race control messages the hub sends out come back,
// drivers "running the eGT3 script" report contacts, and a second steward is online.
//
//   node demo.js            real time
//   node demo.js 4          4x speed
const URL = process.env.EGT3_URL || 'ws://127.0.0.1:9750/bridge';
const SPEED = Number(process.argv[2] || 1);
const HZ = 10;

const NAMES = [
  // made up: not real drivers
  'Kabir Solanki', 'Rian Vale', 'Dev Malhar', 'Tara Venn', 'Nikolai Brandt', 'Isha Korde',
  'Leo Marchetti', 'Sana Orrin', 'Arya Bellamy', 'Milo Hartwig', 'Rohan Desh', 'Finn Calloway',
  'Zoya Merrin', 'Ivo Lindqvist', 'Neel Parrish', 'Maya Torrent', 'Oscar Quill', 'Vikram Thane',
];
const LENGTH_M = 3908;
const SPLITS = [0, 0.333, 0.667];
const BASE_LAP = 85500;
const RACE_LAPS = 10;
const QUALI_MS = 180000;

// ------------------------------------------------------------------ track: a closed curve resampled by arc length

function buildTrack(n = 400) {
  const raw = [];
  for (let k = 0; k < 3000; k++) {
    const a = (k / 3000) * Math.PI * 2;
    const r = 1 + 0.28 * Math.sin(2 * a + 0.6) + 0.12 * Math.sin(3 * a + 1.9) + 0.06 * Math.sin(5 * a + 0.3);
    raw.push([Math.cos(a) * r * 1.35, Math.sin(a) * r]);
  }
  const cum = [0];
  for (let k = 1; k <= raw.length; k++) {
    const p = raw[k - 1], q = raw[k % raw.length];
    cum.push(cum[k - 1] + Math.hypot(q[0] - p[0], q[1] - p[1]));
  }
  const total = cum[cum.length - 1];
  const scale = LENGTH_M / total;
  const pts = [];
  let j = 0;
  for (let k = 0; k < n; k++) {
    const target = (k / n) * total;
    while (cum[j + 1] < target) j++;
    const f = (target - cum[j]) / (cum[j + 1] - cum[j]);
    const p = raw[j], q = raw[(j + 1) % raw.length];
    pts.push([+((p[0] + (q[0] - p[0]) * f) * scale).toFixed(1), +((p[1] + (q[1] - p[1]) * f) * scale).toFixed(1)]);
  }
  return pts;
}
const TRACK = buildTrack();
function worldAt(p) {
  const f = (((p % 1) + 1) % 1) * TRACK.length;
  const k = Math.floor(f), u = f - k;
  const a = TRACK[k], b = TRACK[(k + 1) % TRACK.length];
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
}

// Pace varies along the lap (slow corners, fast straights) but integrates to exactly one lap time.
const pace = (s) => 1 + 0.35 * Math.sin(2 * Math.PI * (3 * s + 0.1));
const PACE_K = (() => { let acc = 0; for (let k = 0; k < 1000; k++) acc += 1 / pace((k + 0.5) / 1000); return acc / 1000; })();

// ------------------------------------------------------------------ session simulation

const rand = (a, b) => a + Math.random() * (b - a);
let simT = 0;
let sessionIndex = 0;
let session;
let cars;
let focus = 0;

function newCar(i) {
  return {
    i, name: NAMES[i], skill: i * 230 + rand(-250, 250), progress: 0, lapStart: 0, secStart: 0, sec: 0,
    lap: 0, target: BASE_LAP, best: 0, last: 0, lastOk: true, splits: [], lastSplits: [], bestSplits: [], bestLapSplits: [],
    pit: false, box: false, boxUntil: 0, pitLap: -1, fin: false, stint: 0, spd: 0, pos: i + 1, driveThrough: false,
  };
}

function startRace() {
  session = { index: sessionIndex++, kind: 3, laps: RACE_LAPS, start: simT + 8000, flag: 0, flagCar: -1, flagUntil: 0, yellowDone: false, finished: false, finishedAt: 0, leaderDone: false };
  const order = cars ? [...cars].sort((a, b) => (a.best || 1e9) - (b.best || 1e9)).map((c) => c.i) : NAMES.map((_, i) => i);
  cars = NAMES.map((_, i) => newCar(i));
  order.forEach((ci, k) => { cars[ci].progress = -0.003 - k * 0.0035; cars[ci].pos = k + 1; });
  // a few cars make one stop
  [...cars].sort(() => Math.random() - 0.5).slice(0, 5).forEach((c) => (c.pitLap = Math.floor(rand(4, 7))));
}

function startQuali() {
  session = { index: sessionIndex++, kind: 2, laps: 0, start: simT, end: simT + QUALI_MS, flag: 0, flagCar: -1, flagUntil: 0, finished: false, finishedAt: 0 };
  cars = NAMES.map((_, i) => newCar(i));
  cars.forEach((c) => { c.progress = rand(0, 1); c.lapStart = simT - c.progress * BASE_LAP; c.outLap = true; c.target = BASE_LAP + c.skill + rand(0, 800); });
}

function rollTarget(c) {
  const lap1 = session.kind === 3 && c.lap === 0 ? 3500 : 0;
  return BASE_LAP + c.skill + rand(-450, 450) + c.stint * 45 + lap1;
}

function step(dt) {
  simT += dt;
  const racing = session.kind === 3 ? simT >= session.start : simT < session.end;

  for (const c of cars) {
    if (c.fin) { c.spd = 0; continue; }
    if (!racing && session.kind === 3) { c.spd = 0; continue; }

    const frac = ((c.progress % 1) + 1) % 1;
    let rate = (pace(frac) * PACE_K) / c.target; // laps per ms

    // pit stop: enter at 0.965 of the pit lap, stop at the box, exit at 0.04 of the next lap
    if (session.kind === 3 && c.pitLap === c.lap && frac > 0.965 && !c.pit) { c.pit = true; }
    if (c.pit) {
      rate = 16.7 / LENGTH_M / 1000;
      if (!c.box && c.boxUntil === 0 && frac > 0.99) {
        // serving a drive-through: no stop
        if (c.driveThrough) c.boxUntil = simT; else { c.box = true; c.boxUntil = simT + rand(22000, 28000); }
      }
      if (c.box) { rate = 0; if (simT >= c.boxUntil) { c.box = false; } }
      if (!c.box && c.boxUntil && frac > 0.04 && frac < 0.5) { c.pit = false; c.pitLap = -1; c.boxUntil = 0; c.stint = c.driveThrough ? c.stint : 0; c.driveThrough = false; }
    }

    const before = c.progress;
    c.progress += rate * dt;
    c.spd = Math.round((rate * LENGTH_M * 1000 * 3.6));

    // sector lines
    const f0 = ((before % 1) + 1) % 1, f1 = ((c.progress % 1) + 1) % 1;
    for (let s = 1; s < SPLITS.length; s++) {
      if (before >= 0 && f0 < SPLITS[s] && f1 >= SPLITS[s] && Math.floor(before) === Math.floor(c.progress)) {
        c.splits[s - 1] = Math.round(simT - c.secStart);
        c.secStart = simT;
        c.sec = s;
      }
    }

    // finish line
    if (Math.floor(c.progress) > Math.floor(before) && c.progress >= 0) {
      if (before >= 0) { // crossing from the grid at the start is not a lap
        const ms = Math.round(simT - c.lapStart);
        c.splits[SPLITS.length - 1] = Math.round(simT - c.secStart);
        c.lap++;
        c.last = ms;
        c.lastSplits = [...c.splits];
        c.lastOk = !c.outLap && Math.random() > 0.05; // out laps and the odd track-limits cut are invalid
        c.outLap = false;
        if (c.lastOk && (!c.best || ms < c.best)) { c.best = ms; c.bestLapSplits = [...c.lastSplits]; }
        if (c.lastOk) c.lastSplits.forEach((v, k) => { if (!c.bestSplits[k] || v < c.bestSplits[k]) c.bestSplits[k] = v; });
        c.stint++;
      }
      c.lapStart = simT;
      c.secStart = simT;
      c.sec = 0;
      c.splits = [];
      c.target = rollTarget(c);
      if (session.kind === 3 && session.leaderDone) { c.fin = true; c.finAt = simT; }
      if (session.kind === 2 && simT >= session.end) { c.fin = true; }
      if (session.kind === 3 && !session.leaderDone && c.lap >= RACE_LAPS) { session.leaderDone = true; c.fin = true; c.finAt = simT; session.flag = 13; }
    }
  }

  // positions
  if (session.kind === 3) {
    const ord = [...cars].sort((a, b) => {
      if (a.fin && b.fin) return a.finAt - b.finAt;
      if (a.fin !== b.fin && Math.abs(a.progress - b.progress) < 1.5) return a.fin ? -1 : 1;
      return b.progress - a.progress;
    });
    ord.forEach((c, k) => (c.pos = k + 1));
    const leader = ord[0];
    if (!session.yellowDone && leader.lap === 3 && leader.progress % 1 > 0.5) {
      session.yellowDone = true;
      session.flag = 2;
      session.flagCar = ord[Math.floor(rand(5, 12))].i;
      session.flagUntil = simT + 9000;
    }
  } else {
    const ord = [...cars].sort((a, b) => (a.best || 1e9) - (b.best || 1e9) || a.i - b.i);
    ord.forEach((c, k) => (c.pos = k + 1));
    if (simT >= session.end && session.flag !== 13) session.flag = 13;
  }
  if (session.flag === 2 && simT > session.flagUntil) { session.flag = 0; session.flagCar = -1; }

  const allDone = cars.every((c) => c.fin) || (session.kind === 2 && simT > session.end + BASE_LAP * 1.3);
  if (allDone && !session.finished) { session.finished = true; session.finishedAt = simT; }
  if (session.finished && simT - session.finishedAt > 15000) (session.kind === 3 ? startQuali : startRace)();
}

// ------------------------------------------------------------------ protocol

const r1 = (v) => Math.round(v * 10) / 10;

function trackMsg() {
  return { type: 'track', id: 'egt3_demo_ring', layout: 'gp', name: 'eGT3 Demo Ring', lengthM: LENGTH_M, splits: SPLITS, points: TRACK };
}

function metaMsg() {
  return {
    type: 'meta',
    server: 'eGT3 Demo Server',
    cars: cars.map((c) => ({
      i: c.i, sid: c.i, name: c.name, nation: 'IND', number: 7 + c.i * 3, team: '', carId: 'merc_custom_livery',
      car: 'Mercedes-AMG GT3', brand: 'Mercedes-Benz', tyre: 'Slick Medium (M)', remote: true, ai: false,
      bestSplits: c.bestSplits, bestLapSplits: c.bestLapSplits,
    })),
  };
}

function liveMsg() {
  const started = session.kind === 3 ? simT >= session.start : true;
  return {
    type: 'live',
    spec: 1,
    t: Math.round(simT),
    session: {
      index: session.index, kind: session.kind, timed: session.kind !== 3, laps: session.laps,
      timeLeft: session.kind === 2 ? Math.max(0, session.end - simT) : 0,
      clock: Math.round(simT - session.start), toStart: session.kind === 3 ? Math.max(-1, session.start - simT) : -1,
      started, finished: session.finished, leaderLaps: Math.max(...cars.map((c) => c.lap)),
      flag: session.flag, flagCar: session.flagCar, online: true, replay: false,
    },
    focus,
    cam: { shot, sets: 3, carCams: 6, free: true },
    weather: { air: 25, road: 39, rain: 0, grip: 0.98 },
    cars: cars.map((c) => {
      const [x, z] = worldAt(c.progress);
      return {
        i: c.i, sid: c.i, pos: c.pos, spl: +((((c.progress % 1) + 1) % 1).toFixed(5)), lap: c.lap,
        lt: started ? Math.round(simT - c.lapStart) : 0, best: c.best, last: c.last, lastOk: c.lastOk,
        sec: c.sec, splits: c.splits.filter((v) => v !== undefined), lastSplits: c.lastSplits,
        pit: c.pit, box: c.box, con: true, hide: false, ret: false, fin: c.fin, spd: c.spd, comp: 1,
        x: r1(x), z: r1(z), dist: r1(Math.max(0, c.progress) * LENGTH_M),
      };
    }),
  };
}

// Telemetry as an AC server passes it on: no brake pressure for other drivers, only their brake lights. The last car
// plays an AI driver on this PC, whose brake pedal is known.
let recording = false;
const TEL_HZ = 20;
let telAcc = 0;
function telMsg() {
  return {
    type: 'tel-data',
    t: Math.round(simT),
    c: cars.map((c) => {
      const s = ((c.progress % 1) + 1) % 1;
      const [x, z] = worldAt(c.progress + Math.sin(c.i) * 0.0002);
      const slope = Math.cos(2 * Math.PI * (3 * s + 0.1 + c.i * 0.002)); // > 0 speeding up, < 0 slowing down
      const moving = c.spd > 0;
      const brake = moving && slope < -0.35 ? Math.min(100, Math.round((-slope - 0.35) * 190)) : 0;
      const gear = moving ? Math.min(6, Math.max(1, Math.floor(c.spd / 42))) : 0;
      return [
        c.i, c.lap, +s.toFixed(5), c.spd, moving && slope > -0.2 ? Math.min(100, Math.round((slope + 0.2) * 170)) : 0,
        c.i === NAMES.length - 1 ? brake : 0, brake > 0 ? 1 : 0, Math.round(95 * Math.sin(2 * Math.PI * (5 * s + 0.2 + c.i * 0.003))),
        gear, moving ? Math.round(4200 + (c.spd / 42 - gear) * 2900) : 1100, 0, 0, r1(x), r1(z), c.pit ? 1 : 0,
      ];
    }),
  };
}

// ------------------------------------------------------------------ connection loop

// ------------------------------------------------------------------ race control: the AC server, drivers, a second steward

const MY_SID = 40;          // the steward running "AC"
const OTHER_STEWARD = 41;
const NO_SCRIPT = new Set([4, 9, 13, 16]); // drivers who joined without the eGT3 script
let seq = 1;
let nextIncidentAt = 20000;
const out = (m) => { if (linked && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const later = (ms, fn) => setTimeout(fn, ms / SPEED);
const clock = () => Math.round(simT - session.start);

function netReport(fromSid, kind, a, b, v1, text = '') {
  const id = fromSid * 65536 + (seq++ & 0xffff);
  out({ type: 'net', channel: 'rc', op: 1, kind, a, b, aSid: a, bSid: b, id, v1, v2: Math.round(((cars[a].progress % 1) + 1) % 1 * 10000), t: clock(), text, fromSid, self: false });
  return id;
}

function simulateIncidents() {
  if (session.kind !== 3 || simT < session.start + 5000 || session.finished || simT < nextIncidentAt) return;
  nextIncidentAt = simT + rand(18000, 40000);
  const ord = [...cars].filter((c) => !c.pit && !c.fin).sort((x, y) => x.pos - y.pos);
  if (ord.length < 2) return;
  const k = Math.floor(rand(1, ord.length));
  const a = ord[k].i, b = ord[k - 1].i;
  const roll = Math.random();
  if (roll < 0.55) {
    // contact: both drivers' scripts report it, from their own side
    const speed = Math.round(rand(6, 48) * 10);
    let firstId = null;
    if (!NO_SCRIPT.has(a)) firstId = netReport(a, 1, a, b, speed);
    later(400, () => { const id = NO_SCRIPT.has(b) ? null : netReport(b, 1, b, a, speed + 30); firstId = firstId ?? id; });
    // the steward's own AC sees it too (for cars without the script this is the only report)
    later(200, () => out({ type: 'incident', kind: 'contact', a, b, v1: speed - 20, v2: 0, t: clock(), text: '' }));
    // the other steward starts investigating some of them
    if (Math.random() < 0.4) later(12000, () => firstId && out({ type: 'net', channel: 'rc', op: 2, kind: 2, id: firstId, a: -1, b: -1, v1: 0, v2: 0, t: clock(), text: 'Steward Two', fromSid: OTHER_STEWARD }));
  } else if (roll < 0.75) {
    if (!NO_SCRIPT.has(a)) netReport(a, 4, a, -1, Math.round(rand(60, 140) * 10));
    else out({ type: 'incident', kind: 'spin', a, b: -1, v1: 900, v2: 0, t: clock(), text: '' });
  } else if (roll < 0.9) {
    netReport(a, 10, a, -1, 1, `Lap ${cars[a].lap} invalidated`);
  } else {
    netReport(a, 2, a, -1, Math.round(rand(25, 70) * 10));
  }
}

function hellos() {
  for (const c of cars) if (!NO_SCRIPT.has(c.i)) out({ type: 'net', channel: 'hello', role: 1, version: 1, text: c.name, fromSid: c.i, self: false });
  out({ type: 'net', channel: 'hello', role: 2, version: 1, text: 'Steward Two', fromSid: OTHER_STEWARD, self: false });
}

// what the hub sends towards "AC"
function onHubMessage(msg) {
  if (msg.type === 'net-send') {
    // the AC server sends it to everyone, us included
    later(150, () => out({ type: 'net', channel: 'rc', op: msg.op, kind: msg.kind, a: msg.aSid, b: msg.bSid, aSid: msg.aSid, bSid: msg.bSid, id: msg.id, v1: msg.v1, v2: msg.v2, t: msg.t, text: msg.text, fromSid: MY_SID, self: true }));
    // a driver given a drive-through serves it on the next lap
    if (msg.op === 3 && msg.kind === 3 && cars[msg.aSid]) { const c = cars[msg.aSid]; c.driveThrough = true; c.pitLap = c.lap; }
  } else if (msg.type === 'flag-send') {
    later(150, () => out({ type: 'net', channel: 'flag', kind: msg.state, v1: msg.speed, id: msg.id, text: msg.text, fromSid: MY_SID, self: true }));
  } else if (msg.type === 'replay') {
    console.log(`[demo] replay at session ${msg.t} ms, car ${msg.car}${msg.waitGo ? ' (clip)' : ''}`);
    later(300, () => out({ type: 'replay-status', job: msg.job, status: msg.waitGo ? 'ready' : 'playing' }));
    if (msg.duration && !msg.waitGo) later(msg.duration * 1000, () => out({ type: 'replay-status', job: msg.job, status: 'done' }));
    replayJobs.set(msg.job, msg);
  } else if (msg.type === 'replay-go') {
    const job = replayJobs.get(msg.job);
    if (job) setTimeout(() => { out({ type: 'replay-status', job: msg.job, status: 'done' }); if (job.exitAfter) out({ type: 'replay-status', status: 'live' }); }, (job.duration || 5) * 1000);
  } else if (msg.type === 'live') {
    out({ type: 'replay-status', status: 'live' });
  } else if (msg.type === 'chat') {
    console.log('[demo] chat command:', msg.text);
  }
}
const replayJobs = new Map();
let shot = 'cockpit'; // camera "AC" shows

startRace();
let ws = null;
let linked = false;
let metaAcc = 0;
let idAcc = 0;

function connect() {
  ws = new WebSocket(URL);
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'hello') {
      linked = true;
      ws.send(JSON.stringify(trackMsg()));
      ws.send(JSON.stringify(metaMsg()));
      out({ type: 'rc-id', mySid: MY_SID, online: true, direct: false, replayFrames: 90000, replayActive: false, queue: 0 });
      hellos();
      console.log('[demo] linked to', URL);
    }
    if (msg.type === 'tel') recording = msg.on;
    if (msg.type === 'shot') {
      if (msg.car !== null) focus = msg.car;
      if (msg.shot) shot = msg.shot;
      console.log(`[demo] on air: ${cars[focus]?.name}, ${shot}`);
    }
    if (msg.type === 'resync') { ws.send(JSON.stringify(trackMsg())); ws.send(JSON.stringify(metaMsg())); }
    onHubMessage(msg);
  };
  ws.onclose = () => { linked = false; setTimeout(connect, 2000); };
  ws.onerror = () => {};
}
connect();

setInterval(() => {
  const dt = (1000 / HZ) * SPEED;
  const sub = 2 * Math.max(1, Math.ceil(SPEED)); // 50 ms steps or shorter
  for (let k = 0; k < sub; k++) {
    step(dt / sub);
    telAcc += dt / sub;
    if (telAcc < 1000 / TEL_HZ) continue;
    telAcc %= 1000 / TEL_HZ;
    if (recording) out(telMsg());
  }
  if (!linked || ws.readyState !== 1) return;
  metaAcc += 1000 / HZ;
  if (metaAcc >= 2000) { metaAcc = 0; ws.send(JSON.stringify(metaMsg())); }
  idAcc += 1000 / HZ;
  if (idAcc >= 2000) { idAcc = 0; out({ type: 'rc-id', mySid: MY_SID, online: true, direct: false, replayFrames: 90000, replayActive: false, queue: 0 }); }
  ws.send(JSON.stringify(liveMsg()));
  simulateIncidents();
}, 1000 / HZ);
