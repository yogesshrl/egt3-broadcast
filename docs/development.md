# Development

```
 Assetto Corsa (spectator PC)            this PC / stream PC                         OBS
 ┌──────────────────────────┐   ws    ┌────────────────────────────┐   ws    ┌──────────────────────┐
 │ apps/lua/EGT3-Broadcast  │ ──────▶ │ egt3-server.exe            │ ──────▶ │ Browser source       │
 │  reads all cars at 10 Hz │ ◀────── │  timing engine (gaps,      │ ◀────── │  http://…:9750/      │
 │  draws the HUD in game   │ focus,  │  battles, overtakes, pits) │  ui     │ Director panel       │
 └──────────────────────────┘ camera  │  event log (server/logs)   │         │  http://…:9750/director
                                      └────────────────────────────┘         └──────────────────────┘
```

## How it works

- **The part inside AC only reads data.** The HUD is a web page drawn by CSP's own Chromium in a separate process.
- **Gaps are timed on 200 lines per lap.** Each crossing is worked out from the car's track position, so gaps don't snap
  to the 100 ms data rate.
- **Session changes are detected three ways:** the session itself, the clock going backwards, or lap counts resetting.
- **If the feed drops for 4 s, the graphics fade out** instead of showing frozen data.
- **The server has no login.** It listens on this PC only, unless phones and other PCs are allowed in the app window. It
  refuses connections that a browser makes from other websites (`server/origin.js`).

## Le Mans Ultimate

```
 LMU shared memory -> egt3-lmu-reader.exe -> server/lmusource.js -> server/lmu.js -> the same track/meta/live messages as AC
 LMU web interface (127.0.0.1:6397)  <->     server/lmusource.js    cameras, car numbers, first track map
```
- `lmu/LmuReader.cs` only copies the memory block the game publishes and hands over the bytes. `server/lmu.js` takes them
  apart. The offsets were worked out from the header files in the game's `Support/SharedMemoryInterface` folder. Those may
  not be redistributed, so they aren't in this repository. If an LMU update changes the layout, compare them there.
- The track map is drawn from where cars drive, and kept in `data/lmu-tracks`.
- The web interface isn't documented by the game's makers. Timing works without it.
- Try it without the game: `node server.js --lmu demo` in `server/` runs a pretend 52-car, 3-class race.
  `--demo 1,420` starts it 420 seconds in.

## Build the zip

```
cd server
npm install
npm run build        # -> dist/EGT3_Broadcast_v<version>.zip
```
The version comes from `ac-app/EGT3-Broadcast/manifest.ini`. GitHub builds the release zip the same way
(`.github/workflows/release.yml`) when a version tag is pushed. The build bundles the server with esbuild, then
turns it into a Node single-executable `egt3-server.exe` with postject. That's why the zip is about 33 MB.
`egt3-server.exe` is unsigned, so on some PCs antivirus may want to scan it the first time.

## Run from source (development)

`start-server.cmd` runs the server from source (needs Node 20+). The AC app sees it running and uses it.

## Test without AC

```
start-demo.cmd
```
This starts the server plus a simulated 18-car AMG GT3 session (race → qualifying → race, looping) and
opens the overlay with a test background. `node server/demo.js 4` runs the simulation at 4× speed.

The demo also simulates race control: incidents, a second steward, drivers with and without the script.

If every car in the entry list has the same number, the HUD and race control leave numbers out.

Unit tests (timing engine, cameras, telemetry and race control): `cd server && npm test`.

## Build your own tools on it

The server is the hub. Any tool can connect to `ws://<host>:9750/feed` and receive:
- `state` 10×/s: session, weather, focused car, the full ordered field (gaps, sectors, pits, laps, positions)
- `track` once: the track outline and sector splits
- `event`: `fastest`, `overtake`, `pit`, `battle`, `flag`, `winner`, `session`

It can also send `focus` (`car`), `camera` (`shot`, for example `tv:0` or `drone`), `ui` and `trigger` messages. Every event is appended to
`server/logs/<date>-events.jsonl`, which is ready for post-race reels, stewarding timelines or stats.

Ideas that fit straight on top: a stint and tyre tracker, replay highlight markers and a live points table across
heats. Stewards' panels connect with `/feed?role=steward` and also receive `rc` updates.

## Layout

```
ac-app/EGT3-Broadcast/  CSP Lua app: feed, director commands, starts the server (manifest.ini, EGT3-Broadcast.lua, icon.png)
                        cam.lua: cameras in AC (AC's own and eGT3's)
                        tel.lua: samples every car while recording is on
                        rc.lua: race control in AC (incident detection, online sync, replays)
driver/                 CSP online script drivers get from the server (flags, penalties, messages, own incidents)
server/racecontrol.js   race control rules: incidents, penalties, flags, classification (pure, unit-tested)
server/rcserver.js      race control hub: settings, sessions, Discord, OBS clips, API
server/telemetry.js     cuts samples into laps per driver and saves them (unit-tested)
overlay/teldata.js      telemetry maths: laps by distance, time delta, CSV (pure, unit-tested)
server/cameras.js       camera director: which car, which camera, how long (pure, unit-tested)
server/server.js        HTTP + WebSocket hub, event log
server/build.mjs        builds the Content Manager zip (dist/)
server/replay.js        real order in replay files, read from the .acreplay (unit-tested)
server/origin.js        keeps other websites out (unit-tested)
server/timing.js        timing engine (pure, unit-tested)
server/demo.js          fake bridge for testing
overlay/index.html      OBS overlay   (overlay.css, overlay.js)
overlay/director.html   director panel (director.js)
overlay/steward.html    race control panel (steward.js, steward.css)
overlay/feed.js         shared connection and formatting helpers
overlay/assets/         eGT3 logo and emblem
```

