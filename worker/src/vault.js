// Passcode vault: holds Rayan's Screen Time passcode so he does not know it,
// and gives it back only after a waiting period. Pure timing logic, no I/O;
// encryption and pushes live in index.js.
//
// Record (KV key "vault"): { cipher, created_at, requested_at, release_at, released_at }
// The passcode itself is never in here in plain text, only `cipher`.

export const HOUR = 60 * 60 * 1000;
// A new code may replace the stored one only right after setup (to retry a
// typo on the iPhone) or once the old one has been given back.
export const SETUP_WINDOW = 15 * 60 * 1000;

export function readDelay(env) {
  const h = Number(env?.VAULT_DELAY_HOURS);
  return (Number.isFinite(h) && h > 0 ? h : 48) * HOUR;
}

/** 4 digits, and not something easy to guess or remember. */
export function validCode(code) {
  if (typeof code !== "string" || !/^\d{4}$/.test(code)) return false;
  if (/^(\d)\1{3}$/.test(code)) return false; // 1111
  const d = [...code].map(Number);
  const steps = d.slice(1).map((x, i) => x - d[i]);
  if (steps.every((s) => s === 1) || steps.every((s) => s === -1)) return false; // 1234, 4321
  if (code.slice(0, 2) === code.slice(2)) return false; // 1212
  if (/^(19|20)\d\d$/.test(code)) return false; // years
  return true;
}

export function canReplace(v, now) {
  return !v || v.released_at != null || now - v.created_at < SETUP_WINDOW;
}

export function store(v, cipher, now) {
  if (!canReplace(v, now)) throw new Error("a passcode is already stored; it can be replaced only after it is given back");
  return { cipher, created_at: now, requested_at: null, release_at: null, released_at: null };
}

/** Start the wait. Asking again while waiting keeps the original time. */
export function request(v, delay, now) {
  if (!v) throw new Error("no passcode is stored");
  if (v.released_at != null || v.requested_at != null) return { vault: v, started: false };
  return { vault: { ...v, requested_at: now, release_at: now + delay }, started: true };
}

export function cancel(v) {
  if (!v || v.released_at != null || v.requested_at == null) return { vault: v, cancelled: false };
  return { vault: { ...v, requested_at: null, release_at: null }, cancelled: true };
}

/** Called every minute by the cron. `due` means: send the passcode now. */
export function due(v, now) {
  if (!v || v.released_at != null || v.release_at == null || now < v.release_at) return { vault: v, due: false };
  return { vault: { ...v, released_at: now }, due: true };
}

/** What the vault page may show. The passcode only once released. */
export function view(v, now) {
  if (!v) return { stored: false };
  if (v.released_at != null) return { stored: true, released: true };
  if (v.requested_at != null) return { stored: true, waiting: true, release_at: v.release_at, left_ms: Math.max(0, v.release_at - now) };
  return { stored: true, locked: true };
}

export function when(ms) {
  return new Date(ms).toLocaleString("en-US", {
    timeZone: "America/New_York",
    weekday: "long",
    hour: "numeric",
    minute: "2-digit",
  });
}
