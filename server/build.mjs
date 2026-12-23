// Builds the Content Manager drag-and-drop package:
//
//   dist/EGT3_Broadcast_v<version>.zip
//     assettocorsa/apps/lua/EGT3-Broadcast/
//       manifest.ini, EGT3-Broadcast.lua, icon.png      (CSP app)
//       server/egt3-server.exe                           (overlay server, Node single executable, no Node install needed)
//       overlay/...                                      (OBS overlay, director panel, race control panel)
//       driver/egt3-race-control.lua                     (CSP online script for drivers, served at /driver/...)
//
// and the Le Mans Ultimate package, a folder to unzip anywhere (LMU takes no in-game apps):
//
//   dist/EGT3_Broadcast_LMU_v<version>.zip
//     EGT3-Broadcast-LMU/  Start eGT3 for LMU.cmd, server/ (egt3-server.exe, egt3-lmu-reader.exe), overlay/
//
// Usage: npm run build
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP_SRC = path.join(ROOT, 'ac-app', 'EGT3-Broadcast');
const version = /VERSION\s*=\s*([^\s;]+)/.exec(fs.readFileSync(path.join(APP_SRC, 'manifest.ini'), 'utf8'))[1];
const DIST = path.join(ROOT, 'dist');
const WORK = path.join(DIST, 'work');
const PKG = path.join(DIST, `EGT3_Broadcast_v${version}`);
const APP_OUT = path.join(PKG, 'assettocorsa', 'apps', 'lua', 'EGT3-Broadcast');

const step = (msg) => console.log(`\n> ${msg}`);
fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });

// 1. one CommonJS file with ws inside (a single executable can't load node_modules)
step('bundling server');
await build({
  entryPoints: [path.join(HERE, 'server.js')],
  outfile: path.join(WORK, 'server.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['bufferutil', 'utf-8-validate'], // optional ws speedups; ws works without them
  define: { 'import.meta.url': '__egt3_url' },
  banner: { js: "const __egt3_url = require('url').pathToFileURL(__filename).href;" },
  logLevel: 'warning',
});

// 2. Node single executable application: node.exe + injected script blob
step('building egt3-server.exe');
const seaConfig = path.join(WORK, 'sea-config.json');
fs.writeFileSync(seaConfig, JSON.stringify({
  main: path.join(WORK, 'server.cjs'),
  output: path.join(WORK, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
}));
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });
const exe = path.join(WORK, 'egt3-server.exe');
fs.copyFileSync(process.execPath, exe);
execFileSync(process.execPath, [
  path.join(HERE, 'node_modules', 'postject', 'dist', 'cli.js'),
  exe, 'NODE_SEA_BLOB', path.join(WORK, 'sea-prep.blob'),
  '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
], { stdio: 'inherit' });

// 3. assemble the app folder exactly as it lands in assettocorsa/
step('assembling package');
fs.mkdirSync(path.join(APP_OUT, 'server'), { recursive: true });
for (const f of fs.readdirSync(APP_SRC)) fs.copyFileSync(path.join(APP_SRC, f), path.join(APP_OUT, f));
fs.copyFileSync(exe, path.join(APP_OUT, 'server', 'egt3-server.exe'));
fs.cpSync(path.join(ROOT, 'overlay'), path.join(APP_OUT, 'overlay'), { recursive: true });
fs.cpSync(path.join(ROOT, 'driver'), path.join(APP_OUT, 'driver'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(APP_OUT, 'LICENSE.txt'));
fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY.md'), path.join(APP_OUT, 'THIRD_PARTY.md'));
fs.copyFileSync(path.join(ROOT, 'licenses', 'node-LICENSE.txt'), path.join(APP_OUT, 'server', 'node-LICENSE.txt'));
fs.writeFileSync(path.join(PKG, 'README.txt'), [
  `eGT3 Broadcast v${version}`,
  '',
  'Install: drag this zip into Content Manager (or copy the assettocorsa folder into your AC folder).',
  'Then in AC: open the "eGT3 Broadcast" app once to see its status. The overlay server starts with AC.',
  '',
  'OBS: Browser source, URL http://127.0.0.1:9750/ , width 1920, height 1080.',
  'Director panel: http://127.0.0.1:9750/director',
  'Telemetry of every driver: http://127.0.0.1:9750/telemetry',
  'Race control (stewards): http://127.0.0.1:9750/steward',
  'Driver script for the AC server: assettocorsa/apps/lua/EGT3-Broadcast/driver/egt3-race-control.lua',
  '',
].join('\r\n'));

// 4. zip (Windows ships bsdtar, which writes zip archives)
step('zipping');
const zip = `${PKG}.zip`;
const bsdtar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'); // not Git's GNU tar
execFileSync(bsdtar, ['-a', '-c', '-f', zip, '-C', PKG, 'assettocorsa', 'README.txt'], { stdio: 'inherit' });

// 5. the same server for Le Mans Ultimate, with the small program that reads the game's shared memory.
//    csc is the C# compiler every Windows has; the .NET it needs to run is part of Windows as well.
step('building egt3-lmu-reader.exe');
const reader = path.join(WORK, 'egt3-lmu-reader.exe');
const csc = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
execFileSync(csc, ['/nologo', '/unsafe', '/optimize', '/platform:x64', `/out:${reader}`, path.join(ROOT, 'lmu', 'LmuReader.cs')], { stdio: 'inherit' });

step('assembling the Le Mans Ultimate package');
const LMU_PKG = path.join(DIST, `EGT3_Broadcast_LMU_v${version}`);
const LMU_OUT = path.join(LMU_PKG, 'EGT3-Broadcast-LMU');
fs.mkdirSync(path.join(LMU_OUT, 'server'), { recursive: true });
fs.copyFileSync(exe, path.join(LMU_OUT, 'server', 'egt3-server.exe'));
fs.copyFileSync(reader, path.join(LMU_OUT, 'server', 'egt3-lmu-reader.exe'));
fs.cpSync(path.join(ROOT, 'overlay'), path.join(LMU_OUT, 'overlay'), { recursive: true });
for (const f of ['Start eGT3 for LMU.cmd', 'README.txt']) {
  fs.writeFileSync(path.join(LMU_OUT, f), fs.readFileSync(path.join(ROOT, 'lmu', f), 'utf8').replace(/\r?\n/g, '\r\n'));
}
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(LMU_OUT, 'LICENSE.txt'));
fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY.md'), path.join(LMU_OUT, 'THIRD_PARTY.md'));
fs.copyFileSync(path.join(ROOT, 'licenses', 'node-LICENSE.txt'), path.join(LMU_OUT, 'server', 'node-LICENSE.txt'));
const lmuZip = `${LMU_PKG}.zip`;
execFileSync(bsdtar, ['-a', '-c', '-f', lmuZip, '-C', LMU_PKG, 'EGT3-Broadcast-LMU'], { stdio: 'inherit' });

fs.rmSync(WORK, { recursive: true, force: true });
for (const z of [zip, lmuZip]) console.log(`\nDone: ${z} (${(fs.statSync(z).size / 1048576).toFixed(1)} MB)`);
