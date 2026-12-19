import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ReplayOrder, readReplay } from './replay.js';
import { RaceState } from './timing.js';

// A made-up race on a round 3 km track, written the way AC writes it: 30 ms frames, 10 s before the start, and a lap
// timer for every car. Car 0 saved the replay and is the slowest; car 3 is an empty server slot.
const STEP = 30, LENGTH = 3000, R = LENGTH / (2 * Math.PI), START = 10000;
const SPEED = [50, 60, 55, 0]; // m/s: laps of 60, 50 and 54.5 s
const BEHIND = [60, 20, 40, 0];
const NAMES = ['Owner', 'Fast', 'Middle', ''];
const driven = (i, f) => -BEHIND[i] + SPEED[i] * Math.max(0, f * STEP - START) / 1000;
const at = (i, f) => {
  const a = driven(i, f) / R;
  return i === 3 ? [0, 0] : [R * Math.cos(a), R * Math.sin(a)];
};

function write(dir, { seconds, clock = true, durationMs = 120000 }) {
  const frames = Math.round(seconds * 1000 / STEP);
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const str = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s)]);
  const step = Buffer.alloc(8); step.writeDoubleLE(STEP);
  const parts = [u32(16), step, str('clear'), str('round'), str(''), u32(4), u32(frames), u32(frames), u32(2), Buffer.alloc(frames * 28)];
  for (let i = 0; i < 4; i++) {
    const body = Buffer.alloc(frames * 284); // two wings
    let line = null;
    for (let f = 0; f < frames; f++) {
      const o = f * 284, [x, z] = at(i, f);
      for (const w of [40, 52, 64, 76]) { body.writeFloatLE(x, o + w); body.writeFloatLE(z, o + w + 8); }
      const lap = Math.floor(driven(i, f) / LENGTH);
      if (f && lap > 0 && lap > Math.floor(driven(i, f - 1) / LENGTH)) line = f;
      body.writeUInt32LE(i === 3 ? 0 : line === null ? 900000 + f * STEP : (f - line) * STEP, o + 240);
    }
    parts.push(str('some_car'), str(NAMES[i]), str('IND'), str(''), str('skin'), u32(frames), u32(2), body);
    parts.push(i === 0 ? Buffer.concat([u32(2), Buffer.alloc(16)]) : u32(0));
  }
  if (clock) {
    const d = Buffer.alloc(frames * 16);
    for (let f = 0; f < frames; f++) { d.writeFloatLE(START - f * STEP, f * 16); d.writeFloatLE(START - f * STEP + durationMs, f * 16 + 4); }
    const z = zlib.deflateSync(d);
    parts.push(Buffer.from('EXT_PERRACEFRAME_v1'), u32(z.length), z);
  }
  fs.mkdirSync(path.join(dir, 'replay'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'cfg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'replay', 'r.acreplay'), Buffer.concat(parts));
  fs.writeFileSync(path.join(dir, 'cfg', 'race.ini'), '[RACE]\r\nCARS=4\r\n\r\n[REPLAY]\r\nACTIVE=1\r\nFILENAME=r.acreplay\r\n\r\n[RESTART]\r\nACTIVE=0\r\n');
}

/** What AC reports: laps for the owner only, and a position worked out from them. */
function frame(f, session = {}) {
  const cars = SPEED.map((_, i) => {
    const d = driven(i, f) / LENGTH, [x, z] = at(i, f);
    return {
      i, sid: i, lap: i === 0 ? Math.max(0, Math.floor(d)) : 0, spl: i === 3 ? 0 : ((d % 1) + 1) % 1, x: +x.toFixed(1), z: +z.toFixed(1),
      lt: 0, best: 0, last: 0, lastOk: true, sec: 0, splits: [], lastSplits: [], pit: false, box: false, con: true, fin: false, ret: false, spd: 0,
    };
  });
  [...cars].sort((a, b) => b.lap + b.spl - a.lap - a.spl).forEach((c, k) => { c.pos = k + 1; });
  const clock = f * STEP - START;
  return { type: 'live', t: 5e6 + f * STEP, focus: 0, cars, session: { index: 0, kind: 3, timed: true, laps: 0, extra: false, clock, started: clock >= 0, flag: 0, flagCar: -1, replay: true, ...session } };
}
const F = (s) => Math.round((s * 1000 + START) / STEP); // frame at s seconds after the start

async function open(options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egt3-replay-'));
  if (options) write(dir, options);
  const order = new ReplayOrder(dir);
  order.log = () => {};
  assert.equal(order.fix(frame(0)), null, 'nothing is shown while the file is read');
  await order.loading;
  return order;
}
const tower = (msg) => msg.cars.filter((c) => c.con).sort((a, b) => a.pos - b.pos).map((c) => [NAMES[c.i], c.lap]);

test('the real order is shown, not the replay owner first', async () => {
  const o = await open({ seconds: 220 });
  assert.equal(o.state, 'ready');
  const raw = frame(F(62));
  assert.equal(raw.cars[0].pos, 1, 'AC puts the owner first');
  assert.deepEqual(tower(o.fix(raw)), [['Fast', 1], ['Middle', 1], ['Owner', 1]]);
  assert.deepEqual(tower(o.fix(frame(F(-5)))), [['Fast', 0], ['Middle', 0], ['Owner', 0]], 'on the grid, behind the line');
  assert.deepEqual(tower(o.fix(frame(F(52)))), [['Fast', 1], ['Middle', 0], ['Owner', 0]], 'second half of lap 1');
});

test('any moment is right after skipping, rewinding and pausing, whatever AC says the time is', async () => {
  const o = await open({ seconds: 220 });
  for (const s of [110, 20, 200, 62, 62, 62]) {
    const shown = o.fix(frame(F(s), { clock: -23295, timeLeft: 999 }));
    assert.ok(Math.abs(shown.session.timeLeft - (120 - s) * 1000) < 40, `time left at ${s} s`);
    assert.ok(Math.abs(shown.t - s * 1000) < 40, `${s} s is found (${shown.t})`);
    assert.deepEqual(shown.cars.slice(0, 3).map((c) => c.lap), [0, 1, 2].map((i) => Math.floor(driven(i, F(s)) / LENGTH)));
  }
});

test('lap times and gaps come from the file', async () => {
  const o = await open({ seconds: 220 });
  const st = new RaceState();
  st.ingestMeta({ cars: NAMES.map((name, i) => ({ i, name, number: i + 1 })) });
  for (let f = F(60); f <= F(112); f += 4) st.ingestLive(o.fix(frame(f)));
  const rows = st.snapshot().rows;
  assert.deepEqual(rows.map((r) => r.name), ['Fast', 'Middle', 'Owner']);
  assert.ok(Math.abs(rows[0].last - 50000) <= STEP, `${rows[0].last}`);
  assert.ok(Math.abs(rows[1].last - 54545) <= STEP, `${rows[1].last}`);
  // Middle is where Fast was: (6720 - 20) m at 60 m/s against (6160 - 40) m at 55 m/s
  const fastThere = (driven(2, F(112)) + 20) / 60;
  assert.ok(Math.abs(rows[1].gap.s - (112 - fastThere)) < 0.05, `${rows[1].gap.s}`);
});

test('the starting grid is the real one, wherever playback begins', async () => {
  const o = await open({ seconds: 220 });
  const st = new RaceState();
  for (let f = F(100); f < F(101); f += 4) st.ingestLive(o.fix(frame(f)));
  assert.deepEqual(st.snapshot().rows.map((r) => [r.i, r.grid, r.gained]), [[1, 1, 0], [2, 2, 0], [0, 3, 0]]);
  for (const c of o.data.cars) assert.ok(c.laps.length || c.absent);
});

test('moving the slider announces nothing', async () => {
  const o = await open({ seconds: 220 });
  const events = [];
  const st = new RaceState((type, e) => type === 'event' && events.push(e.kind));
  for (let f = F(20); f < F(25); f += 4) st.ingestLive(o.fix(frame(f)));
  for (let f = F(115); f < F(119); f += 4) st.ingestLive(o.fix(frame(f)));
  assert.deepEqual(events, []);
});

test('the flag: the leader ends the race, the others finish on their next time over the line', async () => {
  const o = await open({ seconds: 240 }); // 120 s race: Fast crosses at 150.3 s, then Middle at 164.4 s and Owner at 181.2 s
  const fin = (s, session) => o.fix(frame(F(s), session)).cars.filter((c) => c.fin).map((c) => [NAMES[c.i], c.lap, c.pos]);
  assert.deepEqual(fin(149), []);
  assert.deepEqual(fin(152), [['Fast', 3, 1]]);
  assert.deepEqual(fin(230), [['Owner', 3, 3], ['Fast', 3, 1], ['Middle', 3, 2]]);
  assert.deepEqual(fin(152, { extra: true }), [], 'one more lap when the session has it');
  assert.deepEqual(fin(102, { timed: false, laps: 2 }), [['Fast', 2, 1]], 'a race over laps');
});

test('a file without the CSP clock still gives the order', async () => {
  const o = await open({ seconds: 130, clock: false });
  assert.deepEqual(tower(o.fix(frame(F(62)))), [['Fast', 1], ['Middle', 1], ['Owner', 1]]);
});

test('without a readable file, laps are counted from what is watched', async () => {
  const o = await open(null);
  assert.equal(o.state, 'failed');
  let shown;
  for (let f = F(-1); f <= F(62); f += 4) shown = o.fix(frame(f));
  assert.deepEqual(tower(shown).slice(0, 3), [['Fast', 1], ['Middle', 1], ['Owner', 1]]);
});

test('a cut-off or unknown file is refused, not guessed at', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egt3-replay-'));
  write(dir, { seconds: 30 });
  const file = path.join(dir, 'replay', 'r.acreplay');
  fs.truncateSync(file, 400000);
  await assert.rejects(readReplay(file));
  fs.writeFileSync(file, Buffer.alloc(3000));
  await assert.rejects(readReplay(file), /version/);
});
