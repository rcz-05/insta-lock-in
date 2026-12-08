// Cloudflare Worker: HTTP routes, auth, and KV storage around logic.js.

import {
  initialState,
  readConfig,
  status,
  unlock,
  check,
  forceLock,
  enforceCap,
  nag,
  finalPush,
  unlockPush,
  checkIn,
  staleCheck,
} from "./logic.js";
import { renderChecklist } from "./checklist.js";
import * as vault from "./vault.js";
import { renderVault } from "./vaultpage.js";

const KEY = "state";

export async function loadState(env) {
  const raw = await env.LOCK_KV.get(KEY);
  return raw ? { ...initialState(), ...JSON.parse(raw) } : initialState();
}

export async function saveState(env, s) {
  await env.LOCK_KV.put(KEY, JSON.stringify(s));
}

function json(body, code = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status: code,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

// Length safe, constant time string compare.
function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

function authorized(request, env) {
  if (!env.TOKEN) return false; // refuse everything until a secret is set
  const url = new URL(request.url);
  const given = request.headers.get("x-token") ?? url.searchParams.get("t") ?? "";
  return safeEqual(given, env.TOKEN);
}

/**
 * Send one push through Bark (Apple push, straight to the iPhone). Does nothing
 * without BARK_KEY. Never throws, so a push failure cannot break a route or the
 * cron. Tapping a nag opens the checklist. Returns true if sent.
 */
export async function notify(env, msg, fetchFn = fetch) {
  if (!msg || !env.BARK_KEY) return false;
  const body = {
    device_key: env.BARK_KEY,
    title: msg.title,
    body: msg.body,
    group: "insta-lock-in",
    level: msg.level,
  };
  const page = msg.page ?? (msg.checklist ? "/checklist" : null);
  if (page && env.WORKER_URL && env.TOKEN) {
    const base = env.WORKER_URL.replace(/\/+$/, "");
    body.url = `${base}${page}?t=${env.TOKEN}`;
  }
  try {
    const r = await fetchFn("https://api.day.app/push", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    return r.ok;
  } catch {
    return false;
  }
}

// Save the new state, then send the final push if a session just ended.
async function commit(env, prev, next, fetchFn) {
  await saveState(env, next);
  await notify(env, finalPush(prev, next), fetchFn);
}

// The vault lives under its own key so nothing in the lock logic can touch it.
const VAULT = "vault";
const loadVault = async (env) => JSON.parse((await env.LOCK_KV.get(VAULT)) ?? "null");
const saveVault = (env, v) => env.LOCK_KV.put(VAULT, JSON.stringify(v));

// AES-GCM with VAULT_KEY, a Worker secret (32 random bytes, base64) that
// Cloudflare never shows again once set. So KV, the dashboard and wrangler
// only ever see ciphertext.
async function vaultKey(env) {
  if (!env.VAULT_KEY) throw new Error("VAULT_KEY secret is not set");
  const raw = Uint8Array.from(atob(env.VAULT_KEY), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));

export async function seal(env, code) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await vaultKey(env), new TextEncoder().encode(code));
  return `${b64(iv)}.${b64(new Uint8Array(ct))}`;
}

export async function unseal(env, cipher) {
  const [iv, ct] = cipher.split(".").map(unb64);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await vaultKey(env), ct);
  return new TextDecoder().decode(pt);
}

/** Every minute: send the passcode once its waiting period is over. */
export async function vaultTick(env, now, fetchFn = fetch) {
  const v = await loadVault(env);
  const r = vault.due(v, now);
  if (!r.due) return null;
  const code = await unseal(env, v.cipher);
  await saveVault(env, r.vault);
  const msg = {
    title: "Your Screen Time passcode",
    body: `It is ${code}. When you are done, lock it away again: on the Mac, run the vault setup.`,
    level: "timeSensitive",
    page: "/vault",
  };
  await notify(env, msg, fetchFn);
  return msg;
}

/** One cron run: relock at the cap, nag if due. Returns the pushes it sent. */
export async function tick(env, now = Date.now(), fetchFn = fetch) {
  const released = await vaultTick(env, now, fetchFn).catch(() => null);
  const sent = released ? [released] : [];
  const cfg = readConfig(env);
  const prev = await loadState(env);
  const capped = enforceCap(prev, now);
  const r = nag(capped, cfg, now);
  const stale = staleCheck(r.state, now);
  if (stale.state === prev) return sent;
  await saveState(env, stale.state);
  const pushes = [finalPush(prev, stale.state), r.message, stale.message].filter(Boolean);
  for (const msg of pushes) await notify(env, msg, fetchFn);
  return [...sent, ...pushes];
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new Error("body must be JSON");
  }
}

export async function handle(request, env, now = Date.now(), fetchFn = fetch) {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;

  if (route === "GET /") return json({ ok: true, name: "insta-lock-in" });
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);

  if (url.pathname.startsWith("/vault")) {
    try {
      return await handleVault(route, request, env, now, fetchFn);
    } catch (err) {
      return json({ error: err.message }, 400);
    }
  }

  const cfg = readConfig(env);
  const prev = await loadState(env);
  let s = prev;

  try {
    switch (route) {
      case "GET /status": {
        const r = status(s, now);
        await commit(env, prev, r.state, fetchFn);
        return json(r.response);
      }
      case "POST /unlock": {
        const body = await readJson(request);
        const r = unlock(s, body, cfg, now);
        if (r.added > 0) {
          await commit(env, prev, r.state, fetchFn);
          await notify(env, unlockPush(prev, r.state, r.added, now), fetchFn);
        }
        return json({ added: r.added, state: r.state.state, cap_minutes: r.state.cap_minutes });
      }
      case "POST /done": {
        const body = await readJson(request);
        const r = check(s, body, now);
        await commit(env, prev, r.state, fetchFn);
        return json({ done: r.done, state: r.state.state, checked: r.state.checked });
      }
      case "POST /ping": {
        // The Mac checker finished a run.
        const r = checkIn(enforceCap(s, now), now);
        await commit(env, prev, r.state, fetchFn);
        await notify(env, r.message, fetchFn);
        return json({ state: r.state.state, reminded: r.message != null });
      }
      case "POST /lock": {
        s = forceLock(s, now);
        await saveState(env, s);
        return json({ state: s.state });
      }
      case "GET /checklist": {
        // Viewing the page never starts the clock; it only applies the cap.
        s = enforceCap(s, now);
        await commit(env, prev, s, fetchFn);
        return new Response(renderChecklist(s, now), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            // The token is in the page URL; never send it on to Instagram links.
            "referrer-policy": "no-referrer",
          },
        });
      }
      case "GET /state": {
        s = enforceCap(s, now);
        await commit(env, prev, s, fetchFn);
        return json(s);
      }
      default:
        return json({ error: "not found" }, 404);
    }
  } catch (err) {
    return json({ error: err.message }, 400);
  }
}

async function handleVault(route, request, env, now, fetchFn) {
  const v = await loadVault(env);
  const delay = vault.readDelay(env);
  switch (route) {
    case "POST /vault/set": {
      // From the setup script on the Mac. Never echoes the code back.
      const { code } = await readJson(request);
      if (!vault.validCode(code)) throw new Error("code must be 4 digits and hard to guess");
      const next = vault.store(v, await seal(env, code), now);
      await saveVault(env, next);
      await notify(
        env,
        {
          title: "Passcode locked away",
          body: `Your Screen Time passcode is in the vault. If you ever truly need it, tap this, ask for it, and it arrives ${delay / vault.HOUR} hours later.`,
          page: "/vault",
        },
        fetchFn,
      );
      return json({ stored: true, replace_until: now + vault.SETUP_WINDOW });
    }
    case "POST /vault/request": {
      const r = vault.request(v, delay, now);
      if (r.started) {
        await saveVault(env, r.vault);
        await notify(
          env,
          {
            title: "Passcode requested",
            body: `It arrives ${vault.when(r.vault.release_at)}. Changed your mind? Tap this and cancel.`,
            level: "timeSensitive",
            page: "/vault",
          },
          fetchFn,
        );
      }
      return json(vault.view(r.vault, now));
    }
    case "POST /vault/cancel": {
      const r = vault.cancel(v);
      if (r.cancelled) {
        await saveVault(env, r.vault);
        await notify(env, { title: "Request cancelled", body: "Your passcode stays locked away.", page: "/vault" }, fetchFn);
      }
      return json(vault.view(r.vault, now));
    }
    case "GET /vault/status":
      return json(vault.view(v, now));
    case "GET /vault": {
      const shown = vault.view(v, now);
      const code = shown.released ? await unseal(env, v.cipher) : null;
      return new Response(renderVault(shown, code, delay / vault.HOUR, now), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }
    default:
      return json({ error: "not found" }, 404);
  }
}

export default {
  fetch: (request, env) => handle(request, env),
  scheduled: (event, env, ctx) => ctx.waitUntil(tick(env, event.scheduledTime)),
};
