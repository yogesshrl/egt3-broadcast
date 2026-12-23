// A pretend Le Mans Ultimate: writes the bytes egt3-lmu-reader.exe would, for tests and for trying the HUD without the game.
//   node server.js --lmu demo        (then open http://127.0.0.1:9750/ and /director)
import { pathToFileURL } from 'node:url';

const FIRST = ['Arun', 'Ben', 'Carla', 'Dev', 'Elin', 'Felix', 'Gita', 'Hugo', 'Ines', 'Jonas', 'Kavya', 'Liam', 'Mira'];
const LAST = ['Varden', 'Okono', 'Tessel', 'Brandt', 'Quill', 'Marlow', 'Sorano', 'Pell', 'Ridder', 'Castane', 'Holm', 'Nayar', 'Dufay'];
const CLASSES = [
  { cls: 'Hyper', n: 16, lap: 96, model: 'Hypercar', from: 5 },
  { cls: 'LMP2_ELMS', n: 12, lap: 101.5, model: 'LMP2', from: 22 },
  { cls: 'GT3', n: 24, lap: 111, model: 'GT3 car', from: 46 },
];
const LENGTH = 5400, S1 = 0.31, S2 = 0.68;

/** Where the car is on a made-up circuit, in the game's own axes. */
function place(p) {
  const a = 2 * Math.PI * p, r = 620 + 210 * Math.sin(2 * a + 0.4) + 120 * Math.cos(3 * a);
  return [r * 1.35 * Math.cos(a), r * 0.8 * Math.sin(a)];
}

export class LmuSim {
  /** late: seconds the lap counter comes after the car crossed the line. */
  constructor({ session = 10, raceSec = 1500, late = 0.2, seed = 7, cars = null, formation = 6 } = {}) {
    let s = seed;
    this.rand = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
    Object.assign(this, { session, raceSec, late, formation, et: 0, phase: session >= 10 ? 3 : 5, sectorFlags: [11, 11, 11] });
    this.cars = [];
    for (const c of cars || CLASSES) for (let k = 0; k < c.n; k++) {
      const n = this.cars.length;
      this.cars.push({
        slot: n + 3, name: `${FIRST[n % 13]} ${LAST[(n * 5 + Math.floor(n / 13)) % 13]}`, number: c.from + k * 2, cls: c.cls, model: c.model, pace: c.lap + k * 0.13,
        prog: -(n + 1) * 0.0025, counted: 0, crossedAt: null, start: 0, secs: [0, 0], last: [-1, -1, -1], best: [-1, -1, -1], lapFactor: 1,
        pit: 0, pitLap: 6 + (n % 5), fin: 0, speed: 0, hitAt: 0, stopped: false,
      });
    }
    if (session < 10) this.cars.forEach((c, n) => { c.prog = (n * 0.37) % 1; c.pitLap = 0; });
  }

  step(dt) {
    this.et += dt;
    if (this.phase === 3 && this.et >= this.formation) { this.phase = 5; for (const c of this.cars) c.start = this.et; }
    const over = this.et >= this.raceSec;
    for (const c of this.cars) {
      const before = c.prog;
      const p = ((c.prog % 1) + 1) % 1;
      let rate = (1 / c.pace) * c.lapFactor * (1 + 0.25 * Math.sin(6 * Math.PI * p));
      if (this.phase === 3) rate = 0;
      if (c.fin) rate *= 0.4;
      if (c.stopped) rate = 0;
      const lap = Math.floor(c.prog);
      if (c.pitLap && lap === c.pitLap && p > 0.97 && !c.pit) { c.pit = 1; c.boxUntil = 0; }
      if (c.pit) {
        rate = 16.7 / LENGTH;
        if (c.pit === 1 && p > 0.99) { c.pit = 2; c.boxUntil = this.et + 25; }
        if (c.pit === 2) { rate = 0; if (this.et > c.boxUntil) c.pit = 3; }
        if (c.pit === 3 && p > 0.03 && p < 0.5) { c.pit = 0; c.pitLap = 0; }
      }
      c.prog += rate * dt;
      c.speed = rate * LENGTH;
      const now = c.prog, at = (line) => this.et - dt * (now - line) / (now - before || 1);
      const base = Math.floor(before);
      if (before >= 0 && before < base + S1 && now >= base + S1) c.secs[0] = at(base + S1) - c.start;
      if (before >= 0 && before < base + S2 && now >= base + S2) c.secs[1] = at(base + S2) - c.start;
      if (Math.floor(now) > base) {
        const t = at(base + 1);
        if (before >= 0) {
          const ms = t - c.start;
          c.pendingLap = this.session < 10 && c.counted === 0 ? [-1, -1, -1] : [c.secs[0], c.secs[1], ms]; // an out lap has no time
          c.crossedAt = this.et;
          if (over || this.leaderDone?.has(c.cls)) { (this.leaderDone ??= new Set()).add(c.cls); c.finNext = true; }
        }
        c.start = t;
        c.lapFactor = 1 + (this.rand() - 0.5) * 0.012;
      }
      if (c.pendingLap && this.et - c.crossedAt >= this.late) {
        c.last = c.pendingLap;
        if (c.last[2] > 0 && (!(c.best[2] > 0) || c.last[2] < c.best[2])) c.best = c.last;
        c.pendingLap = null;
        c.counted++;
        if (c.finNext) c.fin = 1;
      }
    }
    if (this.leaderDone) this.phase = 8;
    if (this.session >= 10) {
      this.order = [...this.cars].sort((a, b) => (b.fin - a.fin) || (a.fin ? a.place - b.place : b.prog - a.prog));
      this.order.forEach((c, k) => { if (!c.fin || !c.place) c.place = k + 1; });
    } else [...this.cars].sort((a, b) => (a.best[2] > 0 ? a.best[2] : 1e9) - (b.best[2] > 0 ? b.best[2] : 1e9)).forEach((c, k) => { c.place = k + 1; });
  }

  /** The same bytes as one frame of the reader, without its 8-byte header. */
  payload({ telemetry = true } = {}) {
    const n = this.cars.length, s = 548, v = 584, t = 1888;
    const b = Buffer.alloc(12 + s + n * v + (telemetry ? n * t : 0));
    b.writeInt32LE(s, 0); b.writeInt32LE(n * v, 4); b.writeInt32LE(telemetry ? n * t : 0, 8);
    const S = 12;
    b.write('eGT3 Demo Circuit', S); b.writeInt32LE(this.session, S + 64);
    b.writeDoubleLE(this.et, S + 68); b.writeDoubleLE(this.raceSec, S + 76); b.writeInt32LE(2147483647, S + 84); b.writeDoubleLE(LENGTH, S + 88);
    b.writeInt32LE(n, S + 104); b[S + 108] = this.phase;
    this.sectorFlags.forEach((f, k) => b.writeInt8(f, S + 110 + k));
    b.writeDoubleLE(24.2, S + 228); b.writeDoubleLE(33.8, S + 236); b.write('Pretend server', S + 296);
    this.cars.forEach((c, k) => {
      const o = S + s + k * v, p = ((c.prog % 1) + 1) % 1, [x, z] = place(p);
      const d = (at, val) => b.writeDoubleLE(val, o + at);
      b.writeInt32LE(c.slot, o); b.write(c.name, o + 4); b.write(`Demo Team ${c.number} #${c.number}:LM`, o + 36);
      b.writeInt16LE(c.counted, o + 100); b.writeInt8(p < S1 ? 1 : p < S2 ? 2 : 0, o + 102); b.writeInt8(c.fin, o + 103);
      d(104, p * LENGTH); d(128, c.best[0]); d(136, c.best[1]); d(144, c.best[2]); d(152, c.last[0]); d(160, c.last[1]); d(168, c.last[2]);
      d(176, p >= S1 ? c.secs[0] : -1); d(184, p >= S2 ? c.secs[1] : -1);
      b[o + 198] = c.pit ? 1 : 0; b[o + 199] = c.place; b.write(c.cls, o + 200); d(256, c.start);
      d(264, x); d(280, z); d(304, -c.speed); b[o + 457] = c.pit === 2 ? 3 : 0;
      b.writeFloatLE(c.best[0], o + 528); b.writeFloatLE(c.best[1], o + 532); b.write(`car_${c.number}.veh`, o + 544);
      if (!telemetry) return;
      const q = S + s + n * v + k * t;
      b.writeInt32LE(c.slot, q); b.writeInt32LE(c.speed > 60 ? 6 : 3, q + 352); b.writeDoubleLE(6000 + c.speed * 20, q + 356);
      const push = Math.cos(6 * Math.PI * p);
      b.writeDoubleLE(Math.max(0, push), q + 388); b.writeDoubleLE(Math.max(0, -push), q + 396); b.writeDoubleLE(0.3 * Math.sin(10 * Math.PI * p), q + 404);
      b.writeDoubleLE(c.hitAt, q + 552); b.write('Medium', q + 620); b.writeFloatLE(540, q + 692); b.write(c.model, q + 796);
    });
    return b;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const speed = Number(process.argv[2]) || 1, skip = Number(process.argv[3]) || 0, session = Number(process.argv[4]) || 10;
  const sim = new LmuSim({ session, raceSec: Number(process.argv[5]) || 1500 });
  for (let k = 0; k < skip * 20; k++) sim.step(0.05);
  setInterval(() => {
    for (let k = 0; k < speed; k++) sim.step(0.05);
    const body = sim.payload(), head = Buffer.alloc(8);
    head.write('LMU1'); head.writeInt32LE(body.length, 4);
    process.stdout.write(Buffer.concat([head, body]));
  }, 50);
  process.stdin.on('end', () => process.exit()).resume();
}
