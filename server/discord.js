// Discord webhook posts for steward decisions, clips and results. One post at a time, honouring rate limits.
import fs from 'node:fs';
import { numTag } from './timing.js';
import path from 'node:path';

const MAX_FILE = 10 * 1024 * 1024; // Discord's upload limit for servers without boosts
const COLOR = { penalty: 0xff6a13, decision: 0x8b94a1, results: 0x22d36b, flag: 0xffd11a };

export function validWebhook(url) {
  return /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(String(url || '').trim());
}

export class Discord {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.queue = Promise.resolve();
    this.lastError = '';
  }

  enabled(kind) {
    const d = this.getSettings();
    return validWebhook(d.webhook) && (kind === 'test' || d[kind] !== false);
  }

  /** @param {'postPenalties'|'postDecisions'|'postResults'|'postClips'|'test'} kind */
  post(kind, { content = '', embeds = [], file = null }) {
    if (!this.enabled(kind)) return Promise.resolve(false);
    const run = () => this.send({ content, embeds, file });
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  async send({ content, embeds, file }, attempt = 0) {
    const url = this.getSettings().webhook.trim();
    const payload = { username: 'eGT3 Race Control', content: content.slice(0, 2000), embeds: embeds.slice(0, 10), allowed_mentions: { parse: [] } };
    let body;
    let headers = {};
    if (file && fs.existsSync(file) && fs.statSync(file).size <= MAX_FILE) {
      body = new FormData();
      body.append('payload_json', JSON.stringify(payload));
      body.append('files[0]', new Blob([fs.readFileSync(file)]), path.basename(file));
    } else {
      if (file) payload.content = `${payload.content}\n(clip too large to upload: ${path.basename(file)})`.trim();
      body = JSON.stringify(payload);
      headers = { 'content-type': 'application/json' };
    }
    const res = await fetch(`${url}?wait=true`, { method: 'POST', body, headers });
    if (res.status === 429 && attempt < 3) {
      const j = await res.json().catch(() => ({}));
      await new Promise((r) => setTimeout(r, Math.ceil((j.retry_after || 1) * 1000)));
      return this.send({ content, embeds, file }, attempt + 1);
    }
    if (!res.ok) {
      this.lastError = `Discord ${res.status}: ${(await res.text()).slice(0, 200)}`;
      throw new Error(this.lastError);
    }
    this.lastError = '';
    return true;
  }
}

export function penaltyEmbed(p, text, session) {
  return {
    title: `${text} · ${numTag(p.driver)}${p.driver.name}`,
    description: p.reason || undefined,
    color: COLOR.penalty,
    fields: [
      { name: 'Session', value: session || '-', inline: true },
      { name: 'Lap', value: String((p.issuedLap ?? 0) + 1), inline: true },
      { name: 'Status', value: p.status, inline: true },
      { name: 'Steward', value: p.by || '-', inline: true },
    ],
    timestamp: new Date(p.at).toISOString(),
  };
}

export function decisionEmbed(inc, title, session) {
  return {
    title,
    color: COLOR.decision,
    fields: [
      { name: 'Session', value: session || '-', inline: true },
      { name: 'Decision', value: inc.status.replace('-', ' '), inline: true },
      { name: 'Steward', value: inc.by || '-', inline: true },
    ],
    timestamp: new Date().toISOString(),
  };
}

export function resultsEmbed(rows, title) {
  const lines = rows.slice(0, 40).map((r) => {
    const pen = r.penaltySec ? ` (+${r.penaltySec}s)` : r.dsq ? ' (DSQ)' : '';
    const gap = r.lapsDown > 0 ? `+${r.lapsDown}L` : r.gapMs ? `+${(r.gapMs / 1000).toFixed(3)}` : '';
    return `\`${String(r.place).padStart(3)}\` ${numTag(r.driver)}${r.driver.name}${pen} ${gap}`;
  });
  return { title, description: lines.join('\n').slice(0, 4000) || 'No classified cars', color: COLOR.results, timestamp: new Date().toISOString() };
}
