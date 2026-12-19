// Telemetry maths for the telemetry page: laps onto a common distance grid, time delta, CSV. No DOM, tested from server/.

/** name, unit, decimals; 'hold' channels have no values in between two samples. */
export const CHANNELS = {
  spd: { name: 'Speed', unit: 'km/h', d: 0 },
  gas: { name: 'Throttle', unit: '%', d: 0 },
  brk: { name: 'Brake', unit: '%', d: 0 },
  steer: { name: 'Steering', unit: '°', d: 0 },
  gear: { name: 'Gear', unit: '', d: 0, hold: true },
  rpm: { name: 'RPM', unit: '', d: 0 },
  gx: { name: 'Sideways G', unit: 'G', d: 2 },
  gz: { name: 'Forward G', unit: 'G', d: 2 },
  x: { name: 'x', unit: 'm', d: 1 },
  z: { name: 'z', unit: 'm', d: 1 },
};

/** Points on the grid: one every 4 m or so. */
export const gridSize = (lengthM) => Math.min(2000, Math.max(300, Math.round((lengthM || 4000) / 4)));

/**
 * One lap's samples (equal times apart) onto n + 1 points equal distances apart, so laps can be laid over each other.
 * A car that rolls backwards in a spin is read where it first got to each point.
 */
export function resample(cols, n, have = {}) {
  const out = { t: new Array(n + 1) };
  const keys = Object.keys(CHANNELS).filter((k) => cols[k]);
  for (const k of keys) out[k] = new Array(n + 1);
  const { p, t } = cols;
  let j = 0; // first sample at or past the grid point
  for (let g = 0; g <= n; g++) {
    const at = g / n;
    while (j < p.length - 1 && p[j] < at) j++;
    const i = Math.max(0, j - 1);
    const span = p[j] - p[i];
    const f = span > 0 ? Math.min(1, Math.max(0, (at - p[i]) / span)) : 0;
    out.t[g] = t[i] + (t[j] - t[i]) * f;
    for (const k of keys) {
      const a = cols[k][i], b = cols[k][j];
      const hold = CHANNELS[k].hold || (k === 'brk' && have.brk === 'onoff');
      out[k][g] = a === null || b === null ? null : hold ? (f < 1 ? a : b) : a + (b - a) * f;
    }
  }
  return out;
}

/** Seconds lap is behind (+) or ahead (-) of ref at every grid point. */
export const delta = (ref, lap) => lap.t.map((v, g) => (v - ref.t[g]) / 1000);

/** Round axis ticks inside [lo, hi]. */
export function ticks(lo, hi, want = 4) {
  const raw = (hi - lo) / want;
  if (!(raw > 0)) return [lo];
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw - 1e-9);
  const out = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-6; v += step) out.push(+v.toFixed(6) + 0); // + 0: no "-0"
  return out;
}

/** laps: [{ entry, cols }]. Every recorded sample, one row each. A channel AC didn't send is an empty cell. */
export function toCsv(laps, lengthM) {
  // names come from the server's entry list: one starting with = would run as a formula in Excel
  const text = (v) => `"${String(v ?? '').replace(/^([=+\-@\t\r])/, "'$1").replace(/"/g, '""')}"`;
  const keys = Object.keys(CHANNELS);
  const head = ['driver', 'number', 'lap', 'lap_time_ms', 'time_ms', 'distance_m', 'track_position', 'speed_kmh', 'throttle_pct', 'brake_pct', 'steering_deg', 'gear', 'rpm', 'g_sideways', 'g_forward', 'x_m', 'z_m', 'brake_source'];
  const rows = [head.join(',')];
  for (const { entry: e, cols } of laps) {
    const brake = e.have.brk === 'onoff' ? 'brake lights' : e.have.brk ? 'pedal' : '';
    cols.t.forEach((t, k) => rows.push([
      text(e.name), text(e.number), e.lap, e.ms, t, Math.round(cols.p[k] * (lengthM || 0) * 10) / 10, cols.p[k],
      ...keys.map((c) => cols[c]?.[k] ?? ''), brake,
    ].join(',')));
  }
  return rows.join('\r\n') + '\r\n';
}
