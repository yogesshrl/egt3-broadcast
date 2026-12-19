# User guide

Every feature in detail. To install, see the [README](../README.md#install).

## What's on screen

| Widget | What it does |
| --- | --- |
| Header | eGT3 mark, session, lap X / Y or time left, track, air and track temperature |
| Timing tower | Flush against the left edge under the header, with full driver names (very long names shrink to fit). Five sizes, S 90% to XXL 145%, from the director or the settings page. Animated position swaps; INTERVAL / GAP / BEST / LAST / PITS modes; PIT, BOX, FL, finish and OUT chips; focused-car highlight; battle pairs tinted |
| Track map | Built live from the track's AI line; sector and start/finish lines; smoothed car dots with positions; leader and focused car on top |
| Driver card | Follows the in-game camera car (or a pinned driver): position and places gained from the grid, name, number, car, tyre, live lap clock, live sector colours (purple/green/yellow), best/last, gap ahead and behind |
| Battle ribbon | Closest fight under 1.0 s held for 6 s, preferring the focused car |
| Alerts | Fastest lap / provisional pole with sectors and delta, overtakes (confirmed after 1.5 s so flicker at the line doesn't count), pit stops with stationary time, yellow/white/chequered/green flags, new session |
| Results board | Full-screen running order or classification, two columns when there are more than 14 cars |
| Winner card | Chequered winner card with the podium when the leader takes the flag |
| Countdown | Race-start countdown on the grid |

Director panel (`/director`): running order, cameras (below), pin a driver on the card, widget toggles, tower mode,
live event log, and a preview of what's on air. It also works on a phone (see [README](../README.md#use-it)).

## Cameras

Switch by hand from the director panel, from the **eGT3 Cameras** window in AC, or with the numeric keypad in AC (off
until you switch it on). The panel shows the camera AC is really using, not just the one that was asked for.

| Camera | What it is |
| --- | --- |
| TV 1, 2, ... | Trackside cameras, one button per set the track has |
| Helicopter, Chase, Chase far, Cockpit, Bonnet, Bumper, Dash, F6 1..n, Free | AC's own cameras |
| Look back | eGT3: on the roof facing backwards, turning towards the car that is attacking |
| Drone | eGT3: behind and above the car, smoothly turning with it |
| Grid orbit | eGT3: slowly around a car standing on the grid |

Two automatic switches, together or on their own:
- **Auto driver** picks who is on air: the grid and the start, incidents, overtakes, battles, flying laps in qualifying,
  fastest laps, pit stops of the front runners, the leader in the final corners, the winner. When nothing happens it
  tours the field, drivers who haven't been shown first.
- **Auto camera** picks the angle to suit the story, never the same one twice in a row. Choose which cameras it may use.

Pace: calm (14-34 s a shot), normal (9-22 s) or fast (6-14 s). Incidents, overtakes and the finish may cut in after 3 s.
**You always win:** pick a driver or camera yourself, on the panel or with AC's own keys, and that half of the
automation waits 30 s or until "Back to automatic". Replays borrow the camera and give it back.

Keypad: 7 TV, 8 helicopter, 9 drone, 4 chase, 5 cockpit, 6 look back, 1 bonnet, 2 bumper, 3 F6, 0 automatic on/off,
+ and - next and previous car. Pressing TV or F6 again goes to the next one.

The cameras move what this PC shows, so use them on the broadcast PC, not on one you are driving on.

## Telemetry of every driver

Press **RECORD ALL DRIVERS** on the settings page, on the telemetry page (`/telemetry`) or in the eGT3 Broadcast window
in AC. Every car in the session is recorded 20 times a second until you stop it, including in later sessions. Drivers
install nothing. Tell them they are being recorded.

The telemetry page shows what every car is doing right now, lists every saved lap per driver, lays up to three laps over
each other by track position (time delta, speed, throttle, brake, steering, gear, RPM) and exports them as CSV.

What AC gives us, and what it doesn't:

| | Your own car and AI cars | Other drivers online |
|---|---|---|
| Speed, position, throttle, steering, gear, RPM | yes | yes |
| Brake | pedal, 0-100 % | on or off only: servers pass on the brake lights, not the pedal |
| Tyres, fuel, ABS/TC, brake bias, setup | not recorded | never sent by the server |

A channel AC doesn't fill in is shown as missing, never as zero. Only complete laps are saved. A lap is lost if the
driver drops out or teleports to the pits, or if a replay is open on this PC during it (AC then shows the replay's cars,
not the race). Laps are in `Documents/Assetto Corsa/egt3-broadcast/telemetry`, one folder per session, about 20 KB a lap
in the demo; delete a session's folder to remove it.

## Sponsors

eGT3 stays the main brand on every graphic; sponsors fill fixed slots around it. Manage them at
`http://127.0.0.1:9750/settings` (app window → **Sponsors & settings**, or the link in the director). Changes go
live on the OBS overlay and the in-game HUD as soon as you save.

| Slot | Where it shows |
| --- | --- |
| Title sponsor | "Presented by" logo next to the eGT3 mark in the header. One at a time: the first enabled title sponsor in the list |
| Partners | "Official partner" logo under the timing tower, rotating through all enabled partners (every 4–120 s) |
| Moments | Any sponsor can present fastest lap, overtakes, pit stops, battles, the results board or the race winner |
| Sponsor break | Full-screen card for 12 s with the title sponsor and all partners, from the director or settings page |

Logos: PNG, JPG or WebP up to 5 MB (a transparent PNG looks best). Pick a light tile for dark logos. Sponsors are
saved in `Documents\Assetto Corsa\egt3-broadcast\sponsors.json` and their logos in `…\egt3-broadcast\sponsors\`,
so they survive app updates.

## Race control (stewarding)

Stewards open
`http://127.0.0.1:9750/steward` on a PC running AC with this app, joined to the race server (spectating is fine).

| Tab | What it does |
|---|---|
| Incidents | Contacts, wall hits, spins, offs, stopped cars, cuts, speeding and passes under yellow, merged when several sources report the same moment. Watch a replay, mark investigating / no action / racing incident, or penalise |
| Live timing | Order, gaps, pit count, penalties to serve, and which drivers run the eGT3 script. Click a driver to put the camera on them |
| Controls | FCY, VSC, safety car phases, red flag and green, with the speed limit shown to drivers. Hotkeys Ctrl+F1 to F6 work while AC has focus |
| Penalties | Warning, time, drive-through, stop-go, position drop, black-and-white, DSQ. Drive-throughs and stop-gos are detected as served; unserved ones convert to time at the deadline or the finish |
| Messages | Text to all drivers or one driver, shown as a banner in their game, plus server chat and admin commands (kick, ban, next/restart session) |
| Track map | Every incident placed on the track outline |
| Results | Classification with time penalties, position drops and DSQs applied. Download a CSV or post it to Discord |
| Settings | Steward name, penalty rules, neutralisation speeds, hotkeys, Discord webhook, OBS clips, the CSP snippet for the server |

**How incidents are judged.** Track limits are laps AC itself marks invalid; laps through the pits are not counted. A
collision is a contact when AC names the other car, when the two cars' outlines meet, or when the car next to it
reports a collision at the same moment; otherwise it is a wall hit if the car loses more than 10 km/h.

**Several stewards in different places** stay in sync through the AC server itself: no extra server is needed. Every
decision, penalty and flag is sent with CSP's online events, and each steward's panel applies it once. Automatic
actions (converting a penalty, track-limit penalties) are taken by one steward only, so nothing doubles up.

**Drivers install nothing.** The server owner adds the driver script to the server's CSP extra options (copy the
snippet from Settings; on Assetto Hosting: CSP Options > CSP Extra Options). CSP then downloads it for everyone who
joins. It shows flags, speed limits, penalties and messages in game, plays sounds, and reports incidents from each
driver's own car, which is more precise than what a spectator sees. The script is
`apps/lua/EGT3-Broadcast/driver/egt3-race-control.lua`; it has to be hosted at a public URL, for example
`https://raw.githubusercontent.com/yogesshrl/egt3-broadcast/main/driver/egt3-race-control.lua`. Without the script, race control still detects incidents from the steward's own AC, but drivers see
nothing in game: use server chat from the Messages tab to reach them.

**OBS incident clips:** with OBS WebSocket on (Tools > WebSocket Server Settings, port 4455), "Clip" on an incident
rewinds the replay, records it in OBS and attaches the file to the incident (and to Discord if enabled).

**Discord:** paste a channel webhook in Settings to post penalties, decisions, clips and results.

Race control data is saved in `Documents\Assetto Corsa\egt3-broadcast\racecontrol\` (one file per session) and
`racecontrol-settings.json`.

## OBS: one source per widget

`http://127.0.0.1:9750/?only=tower,header` shows only those widgets, so you can place them as separate browser sources.
Names: `header, tower, map, toasts, battle, card, countdown, results, winner`.

## Replays

- **Replay during a live race:** the header says REPLAY and the tower keeps the last live order. The map, driver card and
  battle ribbon hide until you go back to live.
- **Replay file from the menu:** AC only stores the lap count of the driver who saved the replay, so AC itself puts that
  driver first. The server reads the `.acreplay` file and works out the real order, laps, gaps and lap times, also after
  you skip or rewind.

## Where your files are

In `Documents\Assetto Corsa\egt3-broadcast\`: settings (`director.json`, `sponsors.json`,
`racecontrol-settings.json`), event logs (`logs`), telemetry (`telemetry`) and race control sessions (`racecontrol`).
They survive app updates. `racecontrol-settings.json` holds your Discord webhook and OBS password, so don't share it.
