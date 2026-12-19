// The hub has no login: it is meant for this PC and, if switched on, the local network. Browsers let any website open
// a WebSocket to 127.0.0.1 though, so a page the steward happens to have open could wave flags or hand out penalties.
// Browsers always say which site a request comes from; only the hub's own pages get in.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** False when a browser says the request comes from another website. Programs that aren't browsers are let through. */
export function sameSite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;                          // not a browser, or a plain page load
  if (!/^https?:/i.test(origin)) return /^wss?:/i.test(origin); // some WebSocket clients name themselves ws://host
  try {
    const from = new URL(origin);
    return from.host === req.headers.host || LOOPBACK.has(from.hostname);
  } catch { return false; }
}
