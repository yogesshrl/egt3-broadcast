import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LmuState, parseFrame, classTag, kindOf, FLAG_RED } from './lmu.js';
import { LmuSim } from './lmu-demo.js';
import { RaceState } from './timing.js';
import { frameSplitter, startLmu } from './lmusource.js';
import { CameraDirector, DEFAULT_AUTO_SHOTS } from './cameras.js';

/** Runs the pretend game into the timing engine. each(sim, live, race) after every frame. */
function drive({ sim = new LmuSim(), seconds, dt = 0.2, each = () => {}, state = new LmuState() }) {
  const events = [], sent = [];
  const race = new RaceState((type, ev) => { if (type === 'event') events.push({ ...ev, et: sim.et }); });
  for (let k = 0; k < seconds / dt; k++) {
    sim.step(dt);
    for (const m of state.frame(parseFrame(sim.payload()))) {
      sent.push(m);
      if (m.type === 'track') race.ingestTrack(m);
      if (m.type === 'meta') race.ingestMeta(m);
      if (m.type === 'live') { race.ingestLive(m); each(sim, m, race); }
    }
  }
  return { events, sent, race, sim, state, snap: race.snapshot() };
}

test('a frame is read back as it was written', () => {
  const sim = new LmuSim();
  for (let k = 0; k < 2000; k++) sim.step(0.1);
  const f = parseFrame(sim.payload());
  assert.equal(f.track, 'eGT3 Demo Circuit');
  assert.equal(f.cars.length, 52);
  assert.equal(f.tel.size, 52);
  const a = f.cars[5], b = sim.cars[5];
  assert.deepEqual([a.slot, a.name, a.laps, a.place, a.cls, a.last], [b.slot, b.name, b.counted, b.place, b.cls, b.last[2]]);
  assert.equal(f.tel.get(b.slot).tyre, 'Medium');
});

test('nonsense is refused, not shown', () => {
  assert.throws(() => parseFrame(Buffer.alloc(40)));
  const sim = new LmuSim();
  sim.step(0.1);
  const bad = sim.payload();
  bad.writeDoubleLE(NaN, 12 + 88); // track length
  assert.deepEqual(new LmuState().frame(parseFrame(bad)), []);
});

test('classes and sessions', () => {
  assert.deepEqual(['Hyper', 'LMP2', 'LMP2_ELMS', 'LMP3', 'GTE', 'GT3', 'LMGT3'].map(classTag), ['HYPER', 'LMP2', 'LMP2', 'LMP3', 'GTE', 'LMGT3', 'LMGT3']);
  assert.deepEqual([0, 1, 4, 5, 8, 9, 10, 13].map(kindOf), [1, 1, 1, 2, 2, 1, 3, 3]);
});

test('gaps stay right although the lap counter comes late', () => {
  let checked = 0;
  const { race } = drive({ seconds: 420, each(sim, live, rs) {
    if (sim.et < 60) return;
    for (const g of rs.classes) for (let k = 1; k < g.length; k++) {
      const a = sim.cars.find((c) => c.slot === g[k - 1].i + 3), b = sim.cars.find((c) => c.slot === g[k].i + 3);
      if (a.pit || b.pit || b.prog >= a.prog) continue;
      assert.ok(g[k].cint, `no gap for ${b.name} at ${sim.et.toFixed(1)}`);
      assert.equal(g[k].cint.laps, undefined, `${b.name} shown a lap down at ${sim.et.toFixed(1)}`);
      assert.ok(g[k].cint.s < (a.prog - b.prog) * b.pace * 1.6 + 0.5, `gap ${g[k].cint.s} too long at ${sim.et.toFixed(1)}`);
      checked++;
    }
  } });
  assert.ok(checked > 50000, `${checked}`);
  assert.equal(race.rows.length, 52);
});

test('each class has its own order, records and winner', () => {
  const { events, snap } = drive({ sim: new LmuSim({ raceSec: 400 }), seconds: 560 });
  assert.deepEqual(snap.classes, ['HYPER', 'LMP2', 'LMGT3']);
  const winners = events.filter((e) => e.kind === 'winner');
  assert.deepEqual(winners.map((w) => w.cls).sort(), ['HYPER', 'LMGT3', 'LMP2']);
  for (const w of winners) assert.equal(w.podium.length, 3);
  for (const cls of snap.classes) {
    const rows = snap.rows.filter((r) => r.cls === cls);
    assert.deepEqual(rows.map((r) => r.cplace), rows.map((_, k) => k + 1));
    assert.equal(rows.filter((r) => r.fastest).length, 1, cls);
    assert.equal(rows[0].cgap, null);
  }
  assert.equal(events.filter((e) => e.kind === 'session').length, 0);
  assert.ok(events.filter((e) => e.kind === 'pit').length === 0);
  assert.equal(snap.session.flag, 13);
});

test('a prototype lapping a GT car is no overtake', () => {
  const { events } = drive({ seconds: 1250 });
  assert.ok(events.filter((e) => e.kind === 'pit').length > 40);
  for (const e of events.filter((x) => x.kind === 'overtake')) assert.ok(e.cls && e.pos <= 24);
});

test('the track map is learned, saved and used the next time', () => {
  const box = new Map();
  const maps = { load: (k) => box.get(k) || null, save: (k, v) => box.set(k, structuredClone(v)) };
  const { sent } = drive({ seconds: 200, state: new LmuState({ maps }) });
  const last = sent.filter((m) => m.type === 'track').pop();
  assert.equal(last.points.length, 400);
  assert.ok(last.points.every((p) => p && Number.isFinite(p[0])));
  assert.ok(Math.abs(last.splits[1] - 0.31) < 0.01 && Math.abs(last.splits[2] - 0.68) < 0.01, String(last.splits));
  const again = drive({ seconds: 0.4, state: new LmuState({ maps }) }).sent.find((m) => m.type === 'track');
  assert.deepEqual(again.points, last.points);
});

test('flags: formation, green, local yellow, full course yellow, red', () => {
  const sim = new LmuSim(), state = new LmuState();
  const at = (sec) => { let live; for (let k = 0; k < sec / 0.2; k++) { sim.step(0.2); live = state.frame(parseFrame(sim.payload())).find((m) => m.type === 'live'); } return live.session; };
  assert.equal(at(3).started, false);
  const green = at(4);
  assert.deepEqual([green.started, green.flag], [true, 1]);
  assert.equal(at(15).flag, 0);
  sim.sectorFlags = [11, 1, 11];
  assert.deepEqual((({ flag, flagNote }) => [flag, flagNote])(at(1)), [2, 'Sector 2']);
  sim.sectorFlags = [11, 11, 11];
  assert.equal(at(1).flag, 2, 'no flicker');
  assert.equal(at(6).flag, 0);
  sim.phase = 6;
  assert.equal(at(1).flagNote, 'Full course yellow');
  sim.phase = 7;
  assert.equal(at(1).flag, FLAG_RED);
});

test('a new session starts from nothing, a pause changes nothing', () => {
  const state = new LmuState();
  const q = drive({ sim: new LmuSim({ session: 5 }), seconds: 250, state });
  assert.equal(q.snap.session.label, 'QUALIFYING');
  const before = state.t, paused = q.sim.payload();
  for (let k = 0; k < 50; k++) state.frame(parseFrame(paused));
  assert.equal(state.t, before);
  const sim = new LmuSim();
  sim.step(0.2);
  const live = state.frame(parseFrame(sim.payload())).find((m) => m.type === 'live');
  assert.ok(live.t > before);
  assert.equal(live.session.kind, 3);
  q.race.ingestLive(live);
  assert.ok(q.events.some((e) => e.kind === 'session'));
});

test('a slot given to another car is another car; a driver swap is not', () => {
  const sim = new LmuSim(), state = new LmuState();
  const metaOf = () => { sim.step(0.2); return state.frame(parseFrame(sim.payload())); };
  const i = metaOf().find((m) => m.type === 'meta').cars[0].i;
  sim.cars[0].name = 'Second Driver';
  const swapped = metaOf().find((m) => m.type === 'meta').cars[0];
  assert.deepEqual([swapped.i, swapped.name], [i, 'Second Driver']);
  sim.cars[0].number = 99;
  assert.notEqual(metaOf().find((m) => m.type === 'meta').cars[0].i, i);
});

test('contacts and stopped cars reach race control', () => {
  const sim = new LmuSim();
  let hit = false;
  const { sent } = drive({ sim, seconds: 90, each() {
    if (sim.et > 60 && !hit) { hit = true; sim.cars[1].prog = sim.cars[0].prog - 0.0005; sim.cars[0].hitAt = sim.cars[1].hitAt = sim.et; }
    if (sim.et > 70) sim.cars[20].stopped = true;
  } });
  const inc = sent.filter((m) => m.type === 'incident');
  assert.deepEqual(inc.map((x) => x.kind), ['contact', 'stopped']);
  assert.equal(inc[1].a, 20);
});

test('frames are put together however they arrive', () => {
  const got = [];
  const feed = frameSplitter((tag, body) => got.push([tag, body.toString()]));
  const one = (tag, text) => { const b = Buffer.alloc(8 + text.length); b.write(tag); b.writeInt32LE(text.length, 4); b.write(text, 8); return b; };
  const all = Buffer.concat([one('LMU1', 'hello'), one('LMU1', ''), one('LMUE', 'oops')]);
  for (const byte of all) feed(Buffer.from([byte]));
  assert.deepEqual(got, [['LMU1', 'hello'], ['LMU1', ''], ['LMUE', 'oops']]);
  assert.throws(() => feed(Buffer.from('nonsense')));
});

test('the automatic camera only uses cameras the game has', () => {
  const sent = [];
  let now = 1e6;
  const d = new CameraDirector({ ui: { autoDirector: true, autoCamera: true, camPace: 'fast', camShots: DEFAULT_AUTO_SHOTS, camIncidents: true }, send: (o) => sent.push(o), now: () => now });
  const { snap } = drive({ seconds: 60 });
  for (let k = 0; k < 600; k++) { now += 500; const last = sent.filter((x) => x.shot).pop(); if (last) snap.cam = { ...snap.cam, shot: last.shot }; const c = sent.filter((x) => x.car !== null).pop(); if (c) snap.focus = c.car; d.tick(snap); }
  const used = new Set(sent.map((x) => x.shot?.split(':')[0]).filter(Boolean));
  assert.ok(used.size >= 3);
  for (const u of used) assert.ok(['tv', 'chase', 'cockpit', 'bonnet', 'car'].includes(u), u);
});

test('cameras, numbers and focus go through the game\'s web interface', async (t) => {
  const asked = [];
  let focus = 4;
  const web = http.createServer((req, res) => {
    if (req.method === 'PUT') { asked.push(req.url); const m = /focus\/(\d+)$/.exec(req.url); if (m) focus = Number(m[1]); res.end(); return; }
    if (req.url.endsWith('standings')) { res.end(JSON.stringify([3, 4, 5].map((slotID) => ({ slotID, carNumber: `0${slotID}`, fullTeamName: 'Pretend Racing', hasFocus: slotID === focus })))); return; }
    if (req.url.endsWith('sessionInfo')) { res.end(JSON.stringify({ sectorFlag: ['GREEN', 'GREEN', 'YELLOW'] })); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egt3-lmu-'));
  const got = [];
  let bridge = null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = startLmu({
    readerExe: process.execPath, readerArgs: [path.join(here, 'lmu-demo.js'), '2', '30'], dataDir: dir, webPort: web.address().port, log() {},
    hub: { open: (b) => { bridge = b; }, close: () => { bridge = null; }, message: (m) => got.push(m) },
  });
  t.after(() => { src.stop(); web.close(); web.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); });
  const until = async (fn) => { for (let k = 0; k < 100; k++) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`timed out: ${fn}`); };
  await until(() => got.some((m) => m.type === 'meta' && m.cars[0].number === '03'));
  await until(() => got.some((m) => m.type === 'live' && m.focus === 1 && m.session.flagNote === 'Sector 3'));
  assert.equal(got[0].type, 'track');
  bridge.send(JSON.stringify({ type: 'shot', shot: 'tv:0', car: 2 }));
  await until(() => got.some((m) => m.type === 'live' && m.focus === 2 && m.cam.shot === 'tv:0'));
  assert.deepEqual(asked, ['/rest/watch/focus/SCV_TRACKSIDE/GROUP1/false', '/rest/watch/focus/5']);
});
