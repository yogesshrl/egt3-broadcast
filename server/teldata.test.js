import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resample, delta, ticks, toCsv, gridSize } from '../overlay/teldata.js';

const lapOf = (ms, n = 400) => {
  const k = [...Array(n + 1).keys()];
  return { t: k.map((v) => (v / n) * ms), p: k.map((v) => v / n), spd: k.map((v) => 100 + (v / n) * 400), gear: k.map((v) => (v < n / 2 ? 3 : 4)), brk: k.map((v) => (v > 10 && v < 30 ? 100 : 0)) };
};

test('laps of different sample counts line up by distance', () => {
  const a = resample(lapOf(80000, 400), 1000);
  const b = resample(lapOf(81000, 333), 1000);
  assert.equal(a.t.length, 1001);
  const d = delta(a, b);
  assert.equal(d[0], 0);
  assert.ok(Math.abs(d[500] - 0.5) < 1e-6 && Math.abs(d[1000] - 1) < 1e-6);
  assert.ok(Math.abs(a.spd[500] - 300) < 1e-6 && Math.abs(b.spd[500] - 300) < 1e-6);
});

test('gear and on/off brake never get values in between', () => {
  const r = resample(lapOf(80000, 97), 1000, { brk: 'onoff' });
  assert.deepEqual([...new Set(r.gear)], [3, 4]);
  assert.deepEqual([...new Set(r.brk)], [0, 100]);
});

test('rolling backwards in a spin: time never runs backwards', () => {
  const p = [0, 0.2, 0.4, 0.38, 0.37, 0.39, 0.5, 0.8, 1];
  const r = resample({ p, t: p.map((_, k) => k * 1000), spd: p.map((_, k) => k) }, 500);
  for (let g = 1; g < r.t.length; g++) assert.ok(r.t[g] >= r.t[g - 1], `at ${g}`);
  assert.equal(r.t.at(-1), 8000);
});

test('channels AC did not send stay missing, names cannot become formulas', () => {
  assert.equal('gas' in resample(lapOf(80000), 300), false);
  const csv = toCsv([{ entry: { name: '=HYPERLINK("x")', number: '7', lap: 3, ms: 80000, have: { brk: 'onoff' } }, cols: lapOf(80000, 2) }], 4000);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 4);
  assert.ok(lines[1].startsWith('"\'=HYPERLINK(""x"")","7",3,80000,0,0,0,100,,0,'), lines[1]);
  assert.ok(lines[1].endsWith('brake lights'));
  assert.equal(lines[2].split(',').length, lines[0].split(',').length);
});

test('ticks are round and inside the range', () => {
  assert.deepEqual(ticks(0, 100, 2), [0, 50, 100]);
  assert.deepEqual(ticks(62, 247, 3), [100, 200]);
  assert.deepEqual(ticks(1, 6, 5), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(ticks(5, 5), [5]);
  assert.equal(gridSize(0), 1000);
});
