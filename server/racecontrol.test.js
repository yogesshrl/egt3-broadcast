import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RaceState } from './timing.js';
import { RaceControl, OP, KIND_ID, STATUS_ID, PENALTY_ID, PSTATUS_ID, FLAG_ID, FLAG } from './racecontrol.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const car = (i, o = {}) => ({
  i, sid: i + 10, pos: i + 1, spl: 0, lap: 0, lt: 0, best: 0, last: 0, lastOk: true, sec: 0, splits: [], lastSplits: [],
  pit: false, box: false, con: true, hide: false, ret: false, fin: false, spd: 150, comp: 0, x: 0, z: 0, dist: 0, ...o,
});
const frame = (t, cars, s = {}) => ({
  type: 'live', t, focus: 0, weather: { air: 25, road: 39 },
  session: { index: 0, kind: 3, laps: 10, timeLeft: 0, clock: t, toStart: -1, started: true, finished: false, flag: 0, flagCar: -1, leaderLaps: 2, ...s },
  cars,
});

function setup({ online = false, mySid = 10 } = {}) {
  const race = new RaceState();
  const sent = [];
  const flags = [];
  const rc = new RaceControl({ race, send: (op) => { sent.push(op); return true; }, sendFlag: (f) => { flags.push(f); return true; } });
  rc.setIdentity({ mySid, online });
  const feed = (t, cars, s) => {
    const f = frame(t, cars, s);
    race.ingestLive(f);
    rc.ingestLive(f);
  };
  return { race, rc, sent, flags, feed };
}

const report = (o) => ({ op: OP.REPORT, kind: KIND_ID.contact, a: 0, b: 1, v1: 250, v2: 0, t: 1000, text: '', fromSid: 10, ...o });

test('the same contact reported by both drivers is one incident', () => {
  const { rc, feed } = setup();
  feed(0, [car(0), car(1)]);
  rc.ingestNet(report({ id: 10 * 65536 + 1, a: 0, b: 1, t: 5000, v1: 220, fromSid: 10 }));
  rc.ingestNet(report({ id: 11 * 65536 + 1, a: 1, b: 0, t: 5400, v1: 310, fromSid: 11 }));
  assert.equal(rc.incidents.length, 1);
  assert.equal(rc.incidents[0].reports.length, 2);
  assert.equal(rc.incidents[0].speed, 31);
  // a contact between the same pair much later is a new incident
  rc.ingestNet(report({ id: 10 * 65536 + 2, t: 60000, fromSid: 10 }));
  assert.equal(rc.incidents.length, 2);
});

test('repeated op ids are ignored, so a steward never applies their own action twice', () => {
  const { rc, feed } = setup();
  feed(0, [car(0), car(1)]);
  const r = report({ id: 99 });
  rc.ingestNet(r);
  rc.ingestNet(r);
  assert.equal(rc.incidents.length, 1);
  const pen = { op: OP.PENALTY, kind: PENALTY_ID['drive-through'], id: 500, a: 1, v1: 0, v2: 99, t: 3, text: 'Causing a collision', fromSid: 12 };
  rc.ingestNet(pen);
  rc.ingestNet(pen);
  assert.equal(rc.penalties.size, 1);
  assert.equal(rc.incidents[0].status, 'penalised');
  assert.equal(rc.log.filter((l) => l.kind === 'penalty').length, 1);
});

test('decisions and penalties from the panel go out to other stewards online', () => {
  const { rc, sent, feed } = setup({ online: true });
  feed(0, [car(0), car(1)]);
  rc.ingestNet(report({ id: 77 }));
  rc.act({ action: 'decision', incident: 77, status: 'investigating' });
  assert.equal(rc.incidents[0].status, 'investigating');
  assert.equal(sent.at(-1).op, OP.DECISION);
  assert.equal(sent.at(-1).kind, STATUS_ID.investigating);
  const p = rc.act({ action: 'penalty', car: 1, type: 'time', seconds: 5, reason: 'Causing a collision', incident: 77 });
  assert.equal(p.status, 'applied');
  assert.equal(sent.at(-1).op, OP.PENALTY);
  assert.equal(sent.at(-1).aSid, 11, 'cars travel as session IDs, the same on every PC');
});

test('drive-through is served by passing the pit lane without stopping', () => {
  const { rc, feed } = setup();
  feed(0, [car(0, { lap: 2 }), car(1, { lap: 2 })]);
  const p = rc.act({ action: 'penalty', car: 1, type: 'drive-through', reason: 'x' });
  assert.equal(p.status, 'to-serve');
  let t = 100;
  for (let k = 0; k < 5; k++) feed((t += 100), [car(0, { lap: 2 }), car(1, { lap: 2, pit: true, spd: 60 })]);
  feed((t += 100), [car(0, { lap: 2 }), car(1, { lap: 3, pit: false })]);
  assert.equal(rc.penalties.get(p.id).status, 'served');
});

test('stopping in a drive-through does not serve it; missing the deadline converts it to time', () => {
  const { rc, feed } = setup();
  feed(0, [car(0, { lap: 2 }), car(1, { lap: 2 })]);
  const p = rc.act({ action: 'penalty', car: 1, type: 'drive-through', reason: 'x' });
  let t = 100;
  for (let k = 0; k < 5; k++) feed((t += 100), [car(0, { lap: 2 }), car(1, { lap: 2, pit: true, spd: 0, box: true })]);
  feed((t += 100), [car(0, { lap: 2 }), car(1, { lap: 3 })]);
  assert.equal(rc.penalties.get(p.id).status, 'to-serve');
  feed((t += 100), [car(0, { lap: 5 }), car(1, { lap: 5 })]);
  assert.equal(rc.penalties.get(p.id).status, 'converted');
  assert.equal(rc.penalties.get(p.id).seconds, 25);
});

test('stop-go needs the full stationary time', () => {
  const { rc, feed } = setup();
  feed(0, [car(0, { lap: 2 }), car(1, { lap: 2 })]);
  const p = rc.act({ action: 'penalty', car: 1, type: 'stop-go', seconds: 10 });
  let t = 0;
  for (let k = 0; k < 50; k++) feed((t += 100), [car(0, { lap: 2 }), car(1, { lap: 2, pit: true, spd: 0 })]); // 5 s stopped
  feed((t += 100), [car(0, { lap: 2 }), car(1, { lap: 2 })]);
  assert.equal(rc.penalties.get(p.id).status, 'to-serve');
  for (let k = 0; k < 110; k++) feed((t += 100), [car(0, { lap: 2 }), car(1, { lap: 2, pit: true, spd: 0 })]);
  feed((t += 100), [car(0, { lap: 2 }), car(1, { lap: 2 })]);
  assert.equal(rc.penalties.get(p.id).status, 'served');
});

test('a time penalty swaps the classification when the gap is smaller', () => {
  const { rc, race, feed } = setup();
  feed(0, [car(0, { lap: 0, spl: 0.9 }), car(1, { lap: 0, spl: 0.89, pos: 2 })], { started: true });
  // car 0 finishes 3 s ahead of car 1
  feed(600000, [car(0, { lap: 10, fin: true }), car(1, { lap: 9, spl: 0.99, pos: 2 })]);
  feed(603000, [car(0, { lap: 10, fin: true }), car(1, { lap: 10, fin: true, pos: 2 })]);
  rc.act({ action: 'penalty', car: 0, type: 'time', seconds: 5 });
  const cls = rc.classification();
  assert.equal(race.rows[0].i, 0);
  assert.equal(cls[0].i, 1);
  assert.equal(cls[1].i, 0);
  assert.equal(cls[1].gapMs, 2000);
  assert.match(rc.resultsCsv(), /Pos,No,Driver/);
});

test('a pass under full course yellow becomes an incident', () => {
  const { rc } = setup();
  rc.act({ action: 'flag', state: 'fcy' });
  assert.equal(rc.flag.speed, 80);
  rc.onOvertake({ car: { i: 1 }, victim: { i: 0 }, pos: 1, from: 2 });
  assert.equal(rc.incidents[0].kind, 'yellow-pass');
  rc.act({ action: 'flag', state: 'green' });
  rc.onOvertake({ car: { i: 0 }, victim: { i: 1 }, pos: 1, from: 2 });
  assert.equal(rc.incidents.length, 1);
});

test('the flag state from another steward is applied once', () => {
  const { rc } = setup({ online: true });
  rc.ingestNet({ channel: 'flag', kind: FLAG_ID.vsc, v1: 120, id: 4242, fromSid: 12 });
  rc.ingestNet({ channel: 'flag', kind: FLAG_ID.vsc, v1: 120, id: 4242, fromSid: 12 });
  assert.equal(rc.flag.state, 'vsc');
  assert.equal(rc.log.filter((l) => l.kind === 'flag').length, 1);
});

test('automatic track limits: warning, then time penalties', () => {
  const { rc, feed } = setup();
  rc.settings.trackLimits = { auto: true, warnAt: 3, penaltyEvery: 1, penaltySeconds: 5 };
  feed(0, [car(0), car(1)]);
  for (let k = 1; k <= 4; k++) rc.ingestNet(report({ id: 1000 + k, kind: KIND_ID.cut, a: 1, b: -1, t: k * 90000 }));
  const pens = [...rc.penalties.values()];
  assert.deepEqual(pens.map((p) => p.type), ['black-white', 'time']);
});

test('steward entries are left out', () => {
  const { rc, race, feed } = setup();
  race.ingestMeta({ cars: [{ i: 0, name: 'Race Control' }, { i: 1, name: 'Driver' }] });
  rc.settings.hiddenNames = ['race control'];
  feed(0, [car(0), car(1)]);
  rc.ingestNet(report({ id: 5, a: 0, b: -1, kind: KIND_ID.wall }));
  assert.equal(rc.incidents.length, 0);
  assert.equal(rc.classification().length, 1);
});

// The Lua scripts speak the same wire format: keep their numbers in step with this file.
test('Lua scripts use the same op, kind and flag numbers', () => {
  const files = [
    path.join(HERE, '..', 'ac-app', 'EGT3-Broadcast', 'rc.lua'),
    path.join(HERE, '..', 'driver', 'egt3-race-control.lua'),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const table = (name) => {
      const m = new RegExp(`local ${name} = \\{([^}]*)\\}`).exec(src);
      assert.ok(m, `${path.basename(file)} has ${name}`);
      return Object.fromEntries([...m[1].matchAll(/([A-Za-z_]+)\s*=\s*(\d+)/g)].map((x) => [x[1], Number(x[2])]));
    };
    const op = table('OP');
    for (const [k, v] of Object.entries(op)) assert.equal(OP[k], v, `${path.basename(file)} OP.${k}`);
    const kind = table('KIND');
    for (const [k, v] of Object.entries(kind)) assert.equal(KIND_ID[k.replace(/_/g, '-')], v, `${path.basename(file)} KIND.${k}`);
    const flag = table('FLAG');
    for (const [k, v] of Object.entries(flag)) assert.equal(FLAG[v], k.replace(/_/g, '-'), `${path.basename(file)} FLAG.${k}`);
    const ps = table('PSTATUS');
    for (const [k, v] of Object.entries(ps)) assert.equal(PSTATUS_ID[k.replace(/_/g, '-')], v, `${path.basename(file)} PSTATUS.${k}`);
    const pt = table('PENALTY');
    for (const [k, v] of Object.entries(pt)) assert.equal(PENALTY_ID[k.replace(/_/g, '-')], v, `${path.basename(file)} PENALTY.${k}`);
    for (const key of ['egt3rc_v1', 'egt3flag_v1', 'egt3hello_v1']) assert.ok(src.includes(`'${key}'`), `${path.basename(file)} uses channel ${key}`);
  }
});
