// Sponsor configuration: stored next to director.json in the data folder.
//
//   <data>/sponsors.json      settings + sponsor list
//   <data>/sponsors/<id>.png  uploaded logos (png / jpg / webp only)
//
// eGT3 always stays the primary brand; sponsors fill fixed secondary slots:
//   title    one "presented by" sponsor next to the eGT3 mark in the header
//   partner  rotating logo under the timing tower
//   segments a sponsor can "present" an on-screen moment (fastest lap, overtake, pit stop, battle, results, winner)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TIERS = ['title', 'partner'];
export const SEGMENTS = ['fastest', 'overtake', 'pit', 'battle', 'results', 'winner'];
const TILES = ['dark', 'light'];
const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const LOGO_RE = /^[a-z0-9]{8,32}\.(png|jpg|webp)$/;
export const MAX_LOGO_BYTES = 5 * 1024 * 1024;

const DEFAULTS = { rotateSeconds: 12, showPartners: true, showTitle: true, showSegments: true, sponsors: [] };

export class SponsorStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'sponsors.json');
    this.dir = path.join(dataDir, 'sponsors');
    fs.mkdirSync(this.dir, { recursive: true });
    this.config = structuredClone(DEFAULTS);
    try { this.config = sanitize(JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch { /* first run */ }
  }

  get() { return this.config; }

  save(input) {
    this.config = sanitize(input);
    fs.writeFileSync(this.file, JSON.stringify(this.config, null, 2));
    this.cleanupLogos();
    return this.config;
  }

  // Saves an uploaded logo under a random name and returns that name. The caller enforces the size limit.
  saveLogo(contentType, bytes) {
    const ext = MIME_EXT[(contentType || '').split(';')[0].trim().toLowerCase()];
    if (!ext) throw new Error('Logo must be a PNG, JPG or WebP image');
    if (!looksLike(ext, bytes)) throw new Error('File content does not match its image type');
    const name = `${crypto.randomBytes(8).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(this.dir, name), bytes);
    return name;
  }

  logoPath(name) {
    return LOGO_RE.test(name) ? path.join(this.dir, name) : null;
  }

  // Remove uploaded logos no sponsor uses any more (uploads abandoned before saving, deleted sponsors).
  cleanupLogos() {
    const used = new Set(this.config.sponsors.map((s) => s.logo));
    for (const f of fs.readdirSync(this.dir)) {
      if (LOGO_RE.test(f) && !used.has(f)) {
        const age = Date.now() - fs.statSync(path.join(this.dir, f)).mtimeMs;
        if (age > 60 * 60 * 1000) fs.rmSync(path.join(this.dir, f), { force: true }); // keep fresh uploads for an hour
      }
    }
  }
}

function looksLike(ext, b) {
  if (ext === 'png') return b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (ext === 'jpg') return b.length > 3 && b[0] === 0xff && b[1] === 0xd8;
  if (ext === 'webp') return b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

export function sanitize(input) {
  const out = structuredClone(DEFAULTS);
  if (!input || typeof input !== 'object') return out;
  const n = Number(input.rotateSeconds);
  out.rotateSeconds = Number.isFinite(n) ? Math.min(120, Math.max(4, Math.round(n))) : DEFAULTS.rotateSeconds;
  for (const k of ['showPartners', 'showTitle', 'showSegments']) if (typeof input[k] === 'boolean') out[k] = input[k];
  const seen = new Set();
  for (const s of Array.isArray(input.sponsors) ? input.sponsors.slice(0, 40) : []) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.id || '').toLowerCase();
    if (!/^[a-z0-9]{4,32}$/.test(id) || seen.has(id)) continue;
    if (!LOGO_RE.test(String(s.logo || ''))) continue;
    seen.add(id);
    out.sponsors.push({
      id,
      name: String(s.name || '').trim().slice(0, 60) || 'Sponsor',
      tier: TIERS.includes(s.tier) ? s.tier : 'partner',
      logo: s.logo,
      tile: TILES.includes(s.tile) ? s.tile : 'dark',
      enabled: s.enabled !== false,
      segments: Array.isArray(s.segments) ? SEGMENTS.filter((g) => s.segments.includes(g)) : [],
    });
  }
  return out;
}
