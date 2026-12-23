import test from 'node:test';
import assert from 'node:assert/strict';
import { RaceState, driverCode } from './timing.js';

const car = (i, o = {}) => ({
  i, pos: i + 1, spl: 0, lap: 0, lt: 0, best: 0, last: 0, lastOk: true, sec: 0, splits: [], lastSplits: [],
  pit: false, box: false, con: true, hide: false, ret: false, fin: false, spd: 0, comp: 0, x: 0, z: 0, dist: 0, ...o,
});
const frame = (t, cars, s = {}) => ({
  type: 'live', t, focus: 0, weather: { air: 25, road: 39 },
  session: { index: 0, kind: 3, laps: 10, timeLeft: 0, clock: t, toStart: -1, started: true, finished: false, flag: 0, flagCar: -1, ...s },
  cars,
});

test('race interval is interpolated between frames, not snapped to frame time', () => {
  const rs = new RaceState();
  // car A is always 0.0100 laps ahead of car B; both run 0.001 laps per 100 ms => 1.000 s apart
  for (let k = 0; k <= 200; k++) {
    const t = k * 100;
    const a = 0.2 + k * 0.001, b = 0.19 + k * 0.001;
    rs.ingestLive(frame(t, [car(0, { pos: 1, lap: 0, spl: a }), car(1, { pos: 2, lap: 0, spl: b })]));
  }
  const snap = rs.snapshot();
  assert.equal(snap.rows[1].int.s.toFixed(3), '1.000');
});

test('lapped car shows laps, not seconds', () => {
  const rs = new RaceState();
  for (let k = 0; k < 50; k++) {
    rs.ingestLive(frame(k * 100, [car(0, { pos: 1, lap: 3, spl: 0.5 + k * 0.001 }), car(1, { pos: 2, lap: 2, spl: 0.4 + k * 0.001 })]));
  }
  assert.deepEqual(rs.snapshot().rows[1].gap, { laps: 1 });
});

test('position swap must hold before it is called an overtake', () => {
  const events = [];
  const rs = new RaceState((type, ev) => type === 'event' && events.push(ev));
  const at = (t, p0, p1) => rs.ingestLive(frame(t, [car(0, { pos: p0, lap: 2, spl: 0.5 }), car(1, { pos: p1, lap: 2, spl: 0.5 })]));
  at(0, 1, 2);
  at(100, 2, 1); // flicker
  at(200, 1, 2);
  assert.equal(events.filter((e) => e.kind === 'overtake').length, 0);
  for (let t = 300; t <= 2500; t += 100) at(t, 2, 1);
  const ot = events.filter((e) => e.kind === 'overtake');
  assert.equal(ot.length, 1);
  assert.equal(ot[0].car.i, 1);
  assert.equal(ot[0].pos, 1);
});

test('session change resets timing and emits a session event', () => {
  const events = [];
  const rs = new RaceState((type, ev) => type === 'event' && events.push(ev));
  rs.ingestLive(frame(0, [car(0, { best: 90000 })], { kind: 2, index: 0 }));
  rs.ingestLive(frame(100, [car(0)], { kind: 3, index: 1 }));
  assert.ok(events.some((e) => e.kind === 'session'));
  assert.equal(rs.sessionBest, 0);
});

test('fastest lap fires on improvement, not on first sight', () => {
  const events = [];
  const rs = new RaceState((type, ev) => type === 'event' && events.push(ev));
  rs.ingestLive(frame(0, [car(0, { best: 90000 }), car(1, { best: 91000 })], { kind: 2 }));
  assert.equal(events.length, 0);
  rs.ingestLive(frame(100, [car(0, { best: 90000 }), car(1, { best: 89500, last: 89500 })], { kind: 2 }));
  const f = events.find((e) => e.kind === 'fastest');
  assert.equal(f.car.i, 1);
  assert.equal(f.prevMs, 90000);
});

test('driver codes', () => {
  assert.equal(driverCode('Kabir Solanki'), 'SOL');
  assert.equal(driverCode('Neel S V'), 'NEE');
  assert.equal(driverCode('Milo Hartwig (abc)'), 'HAR');
  assert.equal(driverCode('Milo'), 'MIL');
});

// Two cars 1 s apart from t=0 to t=10000, then a replay for 60 s, then back to the race.
const pair = (k, o = {}) => [car(0, { pos: 1, lap: 2, spl: 0.2 + k * 0.001, ...o }), car(1, { pos: 2, lap: 2, spl: 0.19 + k * 0.001, ...o })];
const replayFrames = (rs, from, to) => {
  for (let t = from; t < to; t += 100) {
    const used = rs.ingestLive(frame(t, pair(0, { lap: 0, fin: false, pos: 1 }), { replay: true, clock: null }));
    assert.equal(used, false);
  }
};

test('a replay during a finished race does not restart the session or announce the winner twice', () => {
  const events = [];
  const rs = new RaceState((type, ev) => type === 'event' && events.push(ev));
  for (let k = 0; k <= 100; k++) rs.ingestLive(frame(k * 100, pair(k, { fin: k > 90, best: 90000 })));
  assert.equal(events.filter((e) => e.kind === 'winner').length, 1);
  const before = events.length;
  replayFrames(rs, 10100, 70000);
  assert.equal(rs.snapshot().held, true);
  assert.equal(rs.snapshot().rows[0].lap, 2);
  rs.ingestLive(frame(70000, pair(101, { fin: true, best: 90000 }), { clock: 10100 }));
  assert.equal(rs.snapshot().held, false);
  assert.equal(events.length, before);
  assert.equal(rs.sessionBest, 90000);
});

test('offline the race stands still during a replay: gaps carry on where they were', () => {
  const rs = new RaceState();
  for (let k = 0; k <= 100; k++) rs.ingestLive(frame(k * 100, pair(k)));
  replayFrames(rs, 10100, 70000);
  for (let k = 101; k <= 108; k++) {
    rs.ingestLive(frame(70000 + (k - 101) * 100, pair(k), { clock: k * 100 }));
    assert.ok(Math.abs(rs.snapshot().rows[1].int.s - 1) < 0.11, `gap ${rs.snapshot().rows[1].int.s}`);
  }
});

test('online the race goes on during a replay: missed passes and pit stops are not announced late', () => {
  const events = [];
  const rs = new RaceState((type, ev) => type === 'event' && events.push(ev));
  const at = (t, p0, p1, pit) => rs.ingestLive(frame(t, [car(0, { pos: p0, lap: 2, spl: 0.5, pit }), car(1, { pos: p1, lap: 2, spl: 0.5 })]));
  for (let t = 0; t < 1000; t += 100) at(t, 1, 2, true);
  replayFrames(rs, 1000, 60000);
  for (let t = 60000; t < 65000; t += 100) at(t, 2, 1, false);
  assert.deepEqual(events.filter((e) => e.kind === 'overtake' || e.kind === 'pit'), []);
  assert.equal(rs.snapshot().rows.find((r) => r.i === 0).pitCount, 1);
  for (let t = 65000; t < 68000; t += 100) at(t, 1, 2, false);
  assert.equal(events.filter((e) => e.kind === 'overtake').length, 1);
});

test('a saved replay opened from the start is timed like a race', () => {
  const rs = new RaceState();
  for (let k = 0; k <= 30; k++) assert.equal(rs.ingestLive(frame(k * 100, pair(k), { replay: true, clock: null })), true);
  assert.equal(rs.snapshot().held, false);
  assert.equal(rs.snapshot().rows.length, 2);
});

test('a number every car shares is left out', () => {
  const rs = new RaceState();
  rs.ingestMeta({ cars: [{ i: 0, name: 'A', number: 1 }, { i: 1, name: 'B', number: 1 }] });
  assert.equal(rs.label(0).number, '');
  rs.ingestMeta({ cars: [{ i: 1, name: 'B', number: 27 }] });
  assert.equal(rs.label(0).number, '1');
  assert.equal(rs.label(1).number, '27');
});

test('gaps hold through the whole first lap, also where one car is past the middle of it', () => {
  const rs = new RaceState();
  const lap = 100000;
  for (let t = 0; t < lap * 1.5; t += 100) {
    const at = (p) => ({ spl: ((p % 1) + 1) % 1, lap: Math.max(0, Math.floor(p)) });
    rs.ingestLive(frame(t, [car(0, { pos: 1, ...at(t / lap - 0.002) }), car(1, { pos: 2, ...at((t - 1000) / lap - 0.004) })], { started: true }));
    if (t < 5000) continue;
    const gap = rs.rows[1].int;
    assert.ok(gap && gap.s > 0.9 && gap.s < 1.5, `at ${t}: ${JSON.stringify(gap)}`);
  }
});
