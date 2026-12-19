import test from 'node:test';
import assert from 'node:assert/strict';
import { CameraDirector, DEFAULT_AUTO_SHOTS, HOLD_MS, PACE, cleanCamSettings, parseShot } from './cameras.js';

const row = (i, o = {}) => ({
  i, place: i + 1, name: `Driver ${'ABCDEFGHIJKLMNOP'[i]}${'ABCDEFGHIJKLMNOP'[i]}`, lap: 3, spl: 0.5, spd: 180, lapMs: 40000, pit: false, pitMs: null, fin: false, out: false, ret: false,
  int: i ? { s: 3 } : null, gap: null, sectors: [{ c: null }, { c: null }, { c: null }], ...o,
});

// A fake AC: whatever is sent is on air 100 ms later.
function rig(uiPatch = {}, opts = {}) {
  let t = 1e6, seed = 7;
  const ui = { autoDirector: true, autoCamera: true, camPace: 'normal', camShots: DEFAULT_AUTO_SHOTS, camIncidents: true, camKeys: false, ...uiPatch };
  const state = {
    session: { kind: 3, started: true, timed: false, laps: 20, timeLeft: 0, toStart: -1 }, held: false, focus: 0,
    cam: { shot: 'tv:0', sets: 2, carCams: 4, free: true }, battles: [], rows: Array.from({ length: 8 }, (_, i) => row(i)),
  };
  const cuts = [];
  const dir = new CameraDirector({
    ui, now: () => t, random: () => (seed = (seed * 16807) % 2147483647) / 2147483647,
    send: (o) => {
      cuts.push({ t, ...o, kind: dir.cur.kind });
      if (opts.dead?.includes(o.shot)) o = { ...o, shot: null };
      if (o.car !== null) state.focus = o.car;
      if (o.shot) state.cam.shot = o.shot;
    },
  });
  const run = (ms) => { for (let k = 0; k < ms; k += 100) { t += 100; dir.tick(state); } };
  return { dir, ui, state, cuts, run };
}
const last = (a) => a[a.length - 1];

test('nothing moves while both automatics are off', () => {
  const { cuts, run, state } = rig({ autoDirector: false, autoCamera: false });
  state.battles = [{ a: 2, b: 3, pos: 3, gap: 0.2 }];
  run(120000);
  assert.equal(cuts.length, 0);
});

test('shots keep to the pace, and the camera never repeats itself', () => {
  for (const pace of Object.keys(PACE)) {
    const { cuts, run } = rig({ camPace: pace });
    run(300000);
    assert.ok(cuts.length > 300000 / PACE[pace][1] - 2, `${pace}: ${cuts.length} cuts`);
    for (let k = 1; k < cuts.length; k++) {
      const len = cuts[k].t - cuts[k - 1].t;
      assert.ok(len >= PACE[pace][0] && len <= PACE[pace][1] + 200, `${pace}: ${len} ms`);
      assert.notEqual(cuts[k].shot.split(':')[0], cuts[k - 1].shot.split(':')[0]);
    }
    assert.ok(new Set(cuts.map((c) => c.car)).size >= 5, 'a quiet race tours the field');
  }
});

test('a battle is shown, and looking back is done from the car in front', () => {
  const { cuts, run, state } = rig();
  state.battles = [{ a: 3, b: 4, pos: 4, gap: 0.3 }];
  state.rows[4].int = { s: 0.3 };
  run(240000);
  const shown = cuts.filter((c) => c.kind === 'battle');
  assert.ok(shown.length >= 3);
  for (const c of shown) assert.equal(c.car, c.shot === 'lookback' ? 3 : 4);
  assert.ok(shown.some((c) => c.shot === 'lookback'));
});

test('battles wait for the shot to finish, however close they are', () => {
  const { cuts, run, state } = rig();
  for (let k = 0; k < 60; k++) {
    state.battles = [{ a: k % 6, b: (k % 6) + 1, pos: (k % 6) + 1, gap: 0.05 }];
    run(5000);
  }
  for (let k = 1; k < cuts.length; k++) assert.ok(cuts[k].t - cuts[k - 1].t >= PACE.normal[0]);
});

test('a long fight does not hog the show when there are others', () => {
  const { cuts, run, state } = rig();
  state.battles = [{ a: 0, b: 1, pos: 1, gap: 0.2 }, { a: 4, b: 5, pos: 5, gap: 0.5 }];
  run(300000);
  const pairs = new Set(cuts.filter((c) => c.kind === 'battle').map((c) => (c.car <= 1 ? 'front' : 'back')));
  assert.deepEqual([...pairs].sort(), ['back', 'front']);
});

test('an incident interrupts within a few seconds, unless that is switched off', () => {
  for (const on of [true, false]) {
    const { dir, cuts, run } = rig({ camIncidents: on });
    run(1000);
    dir.onIncident({ kind: 'spin', cars: [6], speed: null });
    run(3500);
    assert.equal(last(cuts).car === 6 && last(cuts).kind === 'incident', on);
  }
});

test('an overtake is shown with the car that did it', () => {
  const { dir, cuts, run } = rig();
  run(4000);
  dir.onEvent({ kind: 'overtake', car: { i: 5, name: 'X' }, victim: { i: 6, name: 'Y' }, pos: 6 });
  run(1000);
  assert.equal(last(cuts).car, 5);
});

test('the finish: leader from the last corners, on a TV camera, then the winner', () => {
  const { dir, cuts, run, state } = rig();
  state.battles = [{ a: 3, b: 4, pos: 4, gap: 0.1 }];
  run(5000);
  Object.assign(state.rows[0], { lap: 19, spl: 0.85 });
  run(4000);
  assert.deepEqual([last(cuts).car, last(cuts).kind, last(cuts).shot], [0, 'finish', 'tv:0']);
  const n = cuts.length;
  run(15000);
  assert.equal(cuts.slice(n).every((c) => c.car === 0), true, 'stays with the leader');
  state.rows[0].fin = true;
  dir.onEvent({ kind: 'winner', car: { i: 0, name: 'X' } });
  run(4000);
  assert.equal(last(cuts).kind, 'winner');
});

test('a car that goes into the pits or leaves is dropped quickly', () => {
  for (const gone of [{ pit: true, pitMs: 60000 }, { out: true }]) {
    const { cuts, run, state } = rig();
    run(2000);
    Object.assign(state.rows[state.focus], gone);
    const was = state.focus;
    run(2500);
    assert.notEqual(last(cuts).car, was);
  }
});

test('the operator wins: a picked driver stays for 30 s while the angle may still change', () => {
  const { dir, cuts, run, state } = rig();
  state.battles = [{ a: 0, b: 1, pos: 1, gap: 0.1 }];
  run(5000);
  dir.manualCar(6);
  const n = cuts.length;
  run(HOLD_MS - 500);
  assert.equal(state.focus, 6);
  assert.ok(cuts.slice(n).length >= 1 && cuts.slice(n).every((c) => c.car === null && c.shot));
  assert.ok(dir.status(state).hold >= 1);
  run(12000);
  assert.notEqual(state.focus, 6);
});

test('a picked camera stays while the driver still changes; "back to automatic" ends it', () => {
  const { dir, cuts, run, state } = rig();
  run(3000);
  dir.manualShot('cockpit');
  const n = cuts.length;
  run(25000);
  assert.ok(cuts.slice(n).length >= 1 && cuts.slice(n).every((c) => c.shot === null && c.car !== null));
  assert.equal(state.cam.shot, 'cockpit');
  dir.resume();
  run(200);
  assert.notEqual(state.cam.shot, 'cockpit');
});

test("AC's own camera and driver keys count as a manual choice", () => {
  const { dir, run, state } = rig();
  run(6000);
  state.cam.shot = 'free';
  run(20000);
  assert.equal(state.cam.shot, 'free');
  const r2 = rig();
  r2.run(6000);
  const pick = (r2.state.focus + 3) % 8;
  r2.state.focus = pick;
  r2.run(20000);
  assert.equal(r2.state.focus, pick);
  assert.ok(dir.status(state).hold > 0);
});

test('a camera AC refuses is given up after two tries', () => {
  const { dir, cuts, run, state } = rig({ camShots: ['heli', 'chase', 'tv'] }, { dead: ['heli'] });
  run(600000);
  assert.equal(cuts.filter((c) => c.shot === 'heli').length, 2);
  assert.deepEqual(dir.status(state).failed, ['heli']);
});

test('only cameras that are switched on and exist here are used', () => {
  const { cuts, run, state } = rig({ camShots: ['tv', 'chase', 'cockpit'] });
  state.cam.sets = 0;
  run(200000);
  assert.deepEqual([...new Set(cuts.map((c) => c.shot))].sort(), ['chase', 'cockpit']);
});

test('automatic camera alone: changes the angle, never the driver', () => {
  const { cuts, run, state } = rig({ autoDirector: false });
  state.focus = 2;
  run(120000);
  assert.ok(cuts.length >= 5 && cuts.every((c) => c.car === null));
  assert.equal(state.focus, 2);
});

test('automatic driver alone: never touches the camera', () => {
  const { cuts, run, state } = rig({ autoCamera: false });
  state.cam.shot = 'bonnet';
  run(120000);
  assert.ok(cuts.length >= 4 && cuts.every((c) => c.shot === null));
});

test('during a replay nothing is sent', () => {
  const { cuts, run, state } = rig();
  run(3000);
  const n = cuts.length;
  state.held = true;
  run(60000);
  assert.equal(cuts.length, n);
});

test('on the grid: around the cars, then the pole sitter for the start', () => {
  const { cuts, run, state } = rig();
  Object.assign(state.session, { started: false, toStart: 60000 });
  state.rows.forEach((r) => { r.spd = 0; });
  run(40000);
  assert.ok(cuts.length >= 2 && cuts.every((c) => c.kind === 'grid'));
  state.session.toStart = 8000;
  run(4000);
  assert.deepEqual([last(cuts).kind, last(cuts).car], ['start', 0]);
  state.session.started = true;
  run(15000);
  assert.equal(state.focus, 0);
});

test('qualifying follows the car on a purple lap', () => {
  const { cuts, run, state } = rig();
  Object.assign(state.session, { kind: 2, timeLeft: 300000 });
  run(5000);
  state.rows[5].sectors[0].c = 'p';
  run(22000);
  assert.ok(cuts.some((c) => c.car === 5 && c.kind === 'flying'));
});

test('next and previous car go round the running order', () => {
  const { dir, state } = rig();
  state.focus = 0;
  dir.step(state, 1);
  assert.equal(state.focus, 1);
  dir.step(state, -1);
  dir.step(state, -1);
  assert.equal(state.focus, 7);
});

test('names and settings from outside are checked', () => {
  assert.equal(parseShot('tv'), 'tv:0');
  assert.equal(parseShot('tv:3'), 'tv:3');
  assert.equal(parseShot('chase:2'), 'chase');
  assert.equal(parseShot(3), 'tv:0');
  assert.equal(parseShot('constructor'), null);
  assert.equal(parseShot({}), null);
  assert.deepEqual(cleanCamSettings({ autoCamera: 'yes', camPace: 'toString', camShots: ['tv', 'tv', 'free', 'nope'], camKeys: true, camIncidents: 1 }), { camShots: ['tv'], camKeys: true });
});
