// Shared connection + formatting helpers for the overlay, director, steward and settings pages.

export function connectFeed(onMessage, onStatus = () => {}, query = '') {
  let ws;
  let retry = 0;
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/feed${query}`;
  const api = {
    send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); },
  };
  function open() {
    ws = new WebSocket(url);
    ws.onopen = () => { retry = 0; onStatus(true); };
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      onMessage(msg);
    };
    ws.onclose = () => {
      onStatus(false);
      setTimeout(open, Math.min(5000, 500 * 2 ** retry++));
    };
    ws.onerror = () => ws.close();
  }
  open();
  return api;
}

export function fmtLap(ms) {
  if (!(ms > 0)) return '-:--.---';
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = Math.floor(ms % 1000);
  return `${m}:${String(s).padStart(2, '0')}.${String(r).padStart(3, '0')}`;
}

export function fmtSector(ms) {
  if (!(ms > 0)) return '';
  return ms >= 60000 ? fmtLap(ms) : (ms / 1000).toFixed(3);
}

export function fmtGap(g, plus = true) {
  if (!g) return '';
  if (g.laps) return `+${g.laps} LAP${g.laps > 1 ? 'S' : ''}`;
  const s = g.s;
  const sign = plus ? '+' : '';
  if (s >= 60) return `${sign}${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
  return `${sign}${s.toFixed(s >= 10 ? 1 : 3)}`;
}

export function fmtClock(ms) {
  if (!(ms > 0)) return '0:00';
  const total = Math.ceil(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

// "Kabir Solanki"      -> { first: "Kabir", last: "SOLANKI" }
// "Tara R Venn"        -> { first: "Tara R", last: "VENN" }
// "Neel S V"           -> { first: "", last: "NEEL S V" }   (initials alone make a poor surname)
// "Milo Hartwig (abc)" -> { first: "Milo", last: "HARTWIG" }
export function splitName(name = '') {
  const clean = name.replace(/\(.*?\)/g, '').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  const tail = parts[parts.length - 1] || '';
  if (parts.length <= 1 || tail.replace(/[^\p{L}]/gu, '').length < 3) return { first: '', last: clean.toUpperCase() };
  return { first: parts.slice(0, -1).join(' '), last: tail.toUpperCase() };
}

// Stable per-driver accent when the entry list has no team colours: spread hues by car number.
export function carHue(row) {
  const n = Number(row.number) || row.i + 1;
  return (n * 47) % 360;
}

// Same idea as the panels on the real cars: red prototypes, blue LMP2, green GT3.
const CLASS_COLOURS = { HYPER: '#e10b1f', LMP2: '#1f6fe0', LMP3: '#8a3fd1', LMGT3: '#0a9a4a', GTE: '#d97a00' };
export const classColour = (cls) => CLASS_COLOURS[cls] || '#59616e';

/** "#27", or '' when the car has no number of its own (the server blanks a number every car shares). */
export const carNo = (d) => (d?.number ? `#${d.number}` : '');

export const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
