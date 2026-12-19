// Minimal OBS WebSocket (v5, built into OBS 28+) client: enough to record incident clips.
// OBS: Tools > WebSocket Server Settings > Enable, port 4455, set a password.
import crypto from 'node:crypto';
import WebSocket from 'ws';

const OP = { Hello: 0, Identify: 1, Identified: 2, Event: 5, Request: 6, RequestResponse: 7 };
const SUB_OUTPUTS = 1 << 6;

export class ObsClient {
  constructor() {
    this.ws = null;
    this.ready = null;
    this.pending = new Map();
    this.listeners = new Set();
    this.status = 'off';
    this.error = '';
  }

  async connect({ host = '127.0.0.1', port = 4455, password = '' } = {}) {
    if (this.ws && this.status === 'connected') return;
    this.close();
    this.status = 'connecting';
    const ws = new WebSocket(`ws://${host}:${port}`);
    this.ws = ws;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('OBS did not answer (is its WebSocket server on?)')); ws.terminate(); }, 5000);
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.op === OP.Hello) {
          const d = { rpcVersion: 1, eventSubscriptions: SUB_OUTPUTS };
          if (m.d.authentication) {
            if (!password) { clearTimeout(timer); reject(new Error('OBS needs a password: set it in Race Control settings')); ws.close(); return; }
            const secret = sha256b64(password + m.d.authentication.salt);
            d.authentication = sha256b64(secret + m.d.authentication.challenge);
          }
          ws.send(JSON.stringify({ op: OP.Identify, d }));
        } else if (m.op === OP.Identified) {
          clearTimeout(timer);
          this.status = 'connected';
          this.error = '';
          resolve();
        } else if (m.op === OP.RequestResponse) {
          const p = this.pending.get(m.d.requestId);
          if (!p) return;
          this.pending.delete(m.d.requestId);
          if (m.d.requestStatus.result) p.resolve(m.d.responseData || {});
          else p.reject(new Error(`OBS: ${m.d.requestStatus.comment || m.d.requestStatus.code}`));
        } else if (m.op === OP.Event) {
          for (const fn of this.listeners) fn(m.d.eventType, m.d.eventData || {});
        }
      });
      ws.on('close', (code, reason) => {
        clearTimeout(timer);
        this.status = 'off';
        if (code === 4009) { this.error = 'OBS rejected the password'; reject(new Error(this.error)); }
        else reject(new Error(`OBS connection closed${reason?.length ? `: ${reason}` : ''}`));
        for (const p of this.pending.values()) p.reject(new Error('OBS disconnected'));
        this.pending.clear();
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        this.status = 'off';
        this.error = err.code === 'ECONNREFUSED' ? 'OBS is not running, or its WebSocket server is off' : err.message;
        reject(new Error(this.error));
      });
    });
    this.ready.catch((err) => { this.error = err.message; });
    return this.ready;
  }

  request(type, data = {}) {
    if (!this.ws || this.status !== 'connected') return Promise.reject(new Error('OBS is not connected'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ op: OP.Request, d: { requestType: type, requestId: id, requestData: data } }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`OBS did not answer ${type}`));
      }, 10000);
    });
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Resolves when the recording output reaches a state, e.g. OBS_WEBSOCKET_OUTPUT_STARTED. */
  waitRecord(state, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const off = this.on((type, d) => {
        if (type === 'RecordStateChanged' && d.outputState === state) { off(); clearTimeout(t); resolve(d); }
      });
      const t = setTimeout(() => { off(); reject(new Error(`OBS recording did not reach ${state}`)); }, timeoutMs);
    });
  }

  close() {
    if (this.ws) { try { this.ws.terminate(); } catch { /* already gone */ } }
    this.ws = null;
    this.status = 'off';
  }
}

function sha256b64(s) {
  return crypto.createHash('sha256').update(s).digest('base64');
}
