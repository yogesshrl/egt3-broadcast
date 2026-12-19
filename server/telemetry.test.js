import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Telemetry, columns, COLS } from './telemetry.js';

const names = { 0: 'Asha', 1: 'Ravi' };
function setup() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'egt3-tel-')), 'telemetry');
  const w = { t: 1000, tel: null, dir };
  w.tel = new Telemetry({ dir, label: (i) => ({ i, name: names[i] || `Car ${i}`, number: String(i + 1) }), now: () => w.t });
  w.tel.setTrack({ id: 'ks_brands/hatch', layout: 'gp', name: 'Brands Hatch', lengthM: 3900 });
  return w;
}
const row = (o) => COLS.map((k) => ({ i: 0, lap: 0, spd: 150, gas: 50, brk: 0, bl: 0, steer: 0, gear: 4, rpm: 6000, gx: 0, gz: 0, x: 0, z: 0, pit: 0, ...o })[k]);
const live = (w, cars, kind = 3) => w.tel.onLive({ session: { kind }, cars });

/** Drives car i from progress a to b (in laps) at lapMs per lap, 20 samples a second. */
function drive(w, i, a, b, lapMs, over = () => ({})) {
  const step = 50 / lapMs;
  for (let p = a; p < b; p += step) {
    w.t += 50;
    const spl = ((p % 1) + 1) % 1;
    w.tel.onSamples({ t: w.t, c: [row({ i, lap: Math.max(0, Math.floor(p)), p: +spl.toFixed(5), spd: 150 + 50 * Math.sin(spl * 20), gas: spl > 0.5 ? 100 : 0, bl: spl < 0.1 ? 1 : 0, gear: spl > 0.5 ? 5 : 3, ...over(p, spl) })] });
  }
}
async function saved(w) {
  await w.tel.queue;
  const list = await w.tel.sessions();
  return list.length ? (await w.tel.readSession(list[0].id)).laps : [];
}

test('nothing is recorded while it is off', async () => {
  const w = setup();
  drive(w, 0, -0.01, 2.1, 20000);
  assert.deepEqual(w.tel.status().laps, 0);
  assert.equal(fs.existsSync(w.dir), false);
});

test('a complete lap is saved with AC lap time, samples fitted to it', async () => {
  const w = setup();
  w.tel.setOn(true);
  drive(w, 0, 0.8, 2.02, 20000); // joined mid-lap: the first part is not a lap
  live(w, [{ i: 0, lap: 2, last: 20080, lastOk: false }]);
  assert.equal(w.tel.status().laps, 0, 'waits for the verdict on the lap');
  w.t += 600;
  live(w, [{ i: 0, lap: 2, last: 20080, lastOk: true }]);
  assert.equal(w.tel.status().laps, 0, 'not counted before it is on disk, or the page would load the list too soon');
  await w.tel.queue;
  assert.equal(w.tel.status().laps, 1);
  assert.equal(w.tel.status().last.ms, 20080);
  const laps = await saved(w);
  assert.equal(laps.length, 1);
  assert.deepEqual([laps[0].name, laps[0].lap, laps[0].ms, laps[0].traceMs, laps[0].ok, laps[0].timed], ['Asha', 2, 20080, 20080, true, true]);
  const cols = await w.tel.readLap(w.tel.session.id, laps[0].id);
  assert.equal(cols.t[0], 0);
  assert.equal(cols.t.at(-1), 20080);
  assert.equal(cols.p[0], 0);
  assert.equal(cols.p.at(-1), 1);
  assert.equal(cols.t.length, cols.gas.length);
});

test('our own timing at the line is good to a few ms', async () => {
  const w = setup();
  w.tel.setOn(true);
  drive(w, 0, 0.98, 2.3, 20013);
  live(w, [{ i: 0, lap: 1, last: 0, lastOk: true }]);
  w.t += 5000;
  live(w, [{ i: 0, lap: 1, last: 0, lastOk: true }]); // AC never counted it
  const [lap] = await saved(w);
  assert.ok(Math.abs(lap.ms - 20013) < 5, String(lap.ms));
  assert.equal(lap.timed, false);
  assert.equal(lap.ok, null);
});

test('race lap 1 keeps its official time although it started at the lights', async () => {
  const w = setup();
  w.tel.setOn(true);
  live(w, []);
  drive(w, 0, -0.01, 1.02, 20000);
  live(w, [{ i: 0, lap: 1, last: 24500, lastOk: true }]);
  w.t += 600;
  live(w, [{ i: 0, lap: 1, last: 24500, lastOk: true }]);
  const [lap] = await saved(w);
  assert.equal(lap.lap, 1);
  assert.equal(lap.ms, 24500);
  assert.ok(Math.abs(lap.traceMs - 20000) < 5);
});

test('laps with a hole, a teleport or a swapped driver are thrown away', async () => {
  for (const spoil of ['gap', 'teleport', 'driver', 'wrongTime']) {
    const w = setup();
    w.tel.setOn(true);
    drive(w, 1, 0.98, 1.5, 20000);
    if (spoil === 'gap') w.t += 2000;
    if (spoil === 'driver') names[1] = 'Someone else';
    drive(w, 1, spoil === 'teleport' ? 1.6 : 1.5, 2.02, 20000);
    const c = [{ i: 1, lap: 2, last: spoil === 'wrongTime' ? 31000 : 20000, lastOk: true }];
    live(w, c);
    w.t += 600;
    live(w, c);
    names[1] = 'Ravi';
    assert.equal((await saved(w)).length, 0, spoil);
  }
});

test('lap count that changes just before the line still gives the right lap', async () => {
  const w = setup();
  w.tel.setOn(true);
  drive(w, 0, 0.98, 2.02, 20000, (p, spl) => ({ lap: Math.floor(p + 0.005) }));
  live(w, [{ i: 0, lap: 2, last: 20000, lastOk: true }]);
  w.t += 600;
  live(w, [{ i: 0, lap: 2, last: 20000, lastOk: true }]);
  assert.equal((await saved(w))[0].lap, 2);
});

test('a new session gets its own folder, and stopping keeps the lap just finished', async () => {
  const w = setup();
  w.tel.setOn(true);
  live(w, [], 2);
  drive(w, 0, 0.98, 2.02, 20000);
  w.tel.endSession();
  live(w, []);
  w.t += 5000;
  drive(w, 0, 0.98, 2.02, 20000);
  w.tel.setOn(false);
  await w.tel.queue;
  const list = await w.tel.sessions();
  assert.deepEqual(list.map((s) => [s.kind, s.laps]), [['race', 1], ['qualifying', 1]]);
});

test('the session being recorded is listed first from its first samples, before any lap is saved', async () => {
  const w = setup();
  w.tel.setOn(true);
  live(w, [], 2);
  drive(w, 0, 0.98, 2.02, 20000);
  live(w, [], 2);
  await w.tel.queue;
  const old = w.tel.status().session;
  w.tel.endSession(); // a new race starts: other drivers, no laps yet
  w.t += 60000;
  drive(w, 1, 0.2, 0.4, 20000);
  live(w, [{ i: 1, lap: 0, last: 0, lastOk: true }]);
  const now = w.tel.status().session;
  assert.ok(now && now !== old, 'a new session id while recording');
  const list = await w.tel.sessions();
  assert.deepEqual(list.map((s) => [s.id, s.kind, s.laps]), [[now, 'race', 0], [old, 'qualifying', 1]]);
  assert.deepEqual((await w.tel.readSession(now)).laps, []);
  w.tel.setOn(false); // nothing saved in it: it goes away
  assert.deepEqual((await w.tel.sessions()).map((s) => s.id), [old]);
});

test('online brake is marked on/off, a real pedal is kept, dead channels are left out', () => {
  const mk = (f) => Array.from({ length: 200 }, (_, k) => ({ t: k * 50, p: k / 200, spd: k, gas: 0, brk: 0, bl: 0, steer: null, gear: 3, rpm: k, gx: 0, gz: 0, x: k, z: k, ...f(k) }));
  const online = columns(mk((k) => ({ bl: k > 50 && k < 80 ? 1 : 0 })), 0);
  assert.equal(online.have.brk, 'onoff');
  assert.deepEqual([online.cols.brk[40], online.cols.brk[60]], [0, 100]);
  assert.deepEqual([online.have.gas, online.have.steer, online.have.gear, online.have.gx], [false, false, false, false]);
  assert.equal('gas' in online.cols, false);
  const own = columns(mk((k) => ({ brk: k > 50 && k < 80 ? k : 0, bl: k > 50 && k < 80 ? 1 : 0 })), 0);
  assert.equal(own.have.brk, true);
  assert.equal(own.cols.brk[60], 60);
  assert.equal(columns(mk(() => ({})), 0).have.brk, false);
});

test('live values: null until AC has filled a channel in', () => {
  const w = setup();
  w.tel.setOn(true);
  w.tel.onSamples({ t: 50, c: [row({ p: 0.5, gas: 0, steer: 0 })] });
  let [c] = w.tel.live();
  assert.deepEqual([c.gas, c.brk, c.steer, c.gear], [null, null, null, 4]);
  w.tel.onSamples({ t: 100, c: [row({ p: 0.501, gas: 80, bl: 1, steer: -12 })] });
  [c] = w.tel.live();
  assert.deepEqual([c.gas, c.brk, c.pedal, c.steer], [80, 100, false, -12]);
  w.t += 5000;
  assert.deepEqual(w.tel.live(), []);
  assert.equal(w.tel.status().receiving, false);
});

test('broken samples and odd ids are refused', async () => {
  const w = setup();
  w.tel.setOn(true);
  for (const m of [{}, { t: 5 }, { t: 5, c: [null, [], ['x'], row({ p: null })] }]) w.tel.onSamples(m);
  assert.equal(w.tel.cars.size, 0);
  for (const id of ['..', '../x', 'a/b', '', null]) {
    assert.equal(await w.tel.readSession(id), null);
    assert.equal(await w.tel.readLap(id, 'c0_l001'), null);
    assert.equal(await w.tel.readLap('abc', id), null);
  }
});
