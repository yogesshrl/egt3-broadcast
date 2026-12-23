<p align="center"><img src="docs/images/banner.jpg" alt="eGT3 Broadcast: TV-style race graphics, cameras and race control for Assetto Corsa"></p>

<p align="center">
  <a href="https://github.com/yogesshrl/egt3-broadcast/releases/latest"><img src="https://img.shields.io/github/v/release/yogesshrl/egt3-broadcast?style=for-the-badge&color=ff6a13&label=download" alt="Latest release"></a>
  <a href="https://github.com/yogesshrl/egt3-broadcast/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/yogesshrl/egt3-broadcast/test.yml?style=for-the-badge&label=tests" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-1c212a?style=for-the-badge" alt="MIT licence"></a>
</p>

<p align="center">
  <b><a href="#install">Install</a></b> · <a href="#use-it">Use it</a> · <a href="#whats-inside">What's inside</a> · <a href="#problems">Problems?</a> · <a href="docs/guide.md">Full guide</a> · <a href="docs/development.md">For developers</a>
</p>

Make your Assetto Corsa and Le Mans Ultimate races look like TV. eGT3 Broadcast adds live timing graphics, a camera director, race control and
telemetry, in the game and in OBS. One drag and drop installs all of it.

We built it for **eGT3, the Indian National Racing Championship** 🇮🇳. It's free, and the code is open.

![The HUD: timing tower, track map, overtake alert, driver card and battle box](docs/images/hud.jpg)

## Install

**You need:** Assetto Corsa on PC, [Content Manager](https://acstuff.club/app/) and
[Custom Shaders Patch](https://acstuff.club/patch/) (CSP) 0.2.0 or newer.

1. **[Download the latest release](https://github.com/yogesshrl/egt3-broadcast/releases/latest).** Under *Assets*, take
   `EGT3_Broadcast_v….zip`, not "Source code". Don't unzip it.
2. **Close Assetto Corsa.**
3. **Drag the zip into Content Manager.** Open the menu (☰) at the top right and click **Install**.
4. **Start a session.** The HUD appears by itself.

### Le Mans Ultimate (beta)

*New, and so far only tested with a simulated race. Try it before you rely on it for an event.*

1. Download `EGT3_Broadcast_LMU_v….zip` from the [latest release](https://github.com/yogesshrl/egt3-broadcast/releases/latest)
   and **unzip it anywhere** outside the game folder.
2. Double-click **Start eGT3 for LMU**. The director page opens.
3. Start the game and join a session, then add the [OBS source](#use-it).

Nothing is installed in the game. Graphics show in OBS, not in the game itself. Race control lists incidents and
penalties, but LMU has no way to send them to drivers, and no replay clips.

### Assetto Corsa: first start

The first time, CSP may need a moment to download its browser component. To check everything, move the mouse to the right
edge of the screen and open **eGT3 Broadcast** from the app bar.

**To update,** do the same with the new zip. Your settings are kept.

## Use it

Everything runs on your own PC while AC is open. Open these in any browser:

| Page | Address |
|---|---|
| 🎛️ **Director:** cameras, drivers, what's on screen | `http://127.0.0.1:9750/director` |
| 🚨 **Race control:** incidents, flags, penalties | `http://127.0.0.1:9750/steward` |
| 📈 **Telemetry** of every driver | `http://127.0.0.1:9750/telemetry` |
| ⚙️ **Settings:** sponsors and sizes | `http://127.0.0.1:9750/settings` |

**Stream with OBS**
1. Add a **Browser** source.
2. Set the URL to `http://127.0.0.1:9750/`, width `1920`, height `1080`.
3. Place it above your game capture. In the app window in AC, turn off *Show the HUD in game* so it isn't drawn twice.

**From a phone or a second PC:** tick *Allow director from phones / other PCs* in the app window and restart AC. There is no
password, so only do this on a network you trust.

## What's inside

<table>
<tr>
<td width="50%"><img src="docs/images/director.jpg" alt="Director panel"><br><b>🎥 Camera director</b><br>Pick any driver and camera with a click, or let it find the battles, overtakes and incidents by itself.</td>
<td width="50%"><img src="docs/images/race-control.jpg" alt="Race control"><br><b>🚨 Race control</b><br>A list of incidents with one-click replays, penalties, and results you can download.</td>
</tr>
<tr>
<td><img src="docs/images/telemetry.jpg" alt="Telemetry"><br><b>📈 Telemetry for every driver</b><br>Record everyone with one button. Compare up to three laps by speed, throttle, brake, steering and time lost.</td>
<td><img src="docs/images/flags.jpg" alt="Flags"><br><b>🟡 Flags</b><br>Full course yellow, virtual safety car, safety car, red and green. Hotkeys for all but red.</td>
</tr>
</table>

**Also on screen:** timing tower in five sizes, track map, driver card, battle box, alerts for overtakes, fastest laps and
pit stops, start countdown, results board and winner card. Sponsors get their own slots.

**Replays show the real order.** AC only saves the lap count of the driver who recorded a replay. The mod works out everyone
else's laps from the file.

**Drivers install nothing.** Only the PC that broadcasts needs the mod.

## Good to know

This is a **beta**. We use it for our own league, but some parts have had little testing in real races:

- automatic contact and track limit detection, so check incidents before you give a penalty
- flags and messages on drivers' screens, and several stewards working together
- OBS incident clips and Discord posts

For other drivers online, AC only sends whether they brake, not how hard. That's why their brake trace is just on or off.
Recording telemetry? Tell your drivers.

## Problems?

| What you see | What to do |
|---|---|
| No HUD | Open the **eGT3 Broadcast** app in AC: it shows what is missing. Check that CSP is on and is 0.2.0 or newer |
| Antivirus or SmartScreen warns about `egt3-server.exe` | The file isn't signed. GitHub builds it from the code here, and you can [build it yourself](docs/development.md#build-the-zip) |
| Nothing in OBS | AC has to be running. Open `http://127.0.0.1:9750/` in a browser to check, then refresh the OBS source |
| Phone can't open the director | Tick the option above, restart AC, and say yes when Windows asks about the firewall |

Still stuck? [Open an issue](https://github.com/yogesshrl/egt3-broadcast/issues) with your CSP version and a screenshot of the
app window.

## Try it without Assetto Corsa

With [Node.js](https://nodejs.org) 20 or newer, download the code and run `start-demo.cmd`. It plays a made-up race with 18
cars.

## Contributing

Ideas, bug reports and pull requests are welcome. [docs/development.md](docs/development.md) explains how it works and how to
build your own tools on its live feed.

## Licence

The code is [MIT](LICENSE): use it, change it, share it. The eGT3 name and logos are not included, so please use your own
if you run it for another league. Details are in [THIRD_PARTY.md](THIRD_PARTY.md).

<sub>The HUD picture shows the demo race over an AI-enhanced screenshot; the driver names are made up. Not affiliated with
Kunos Simulazioni.</sub>
