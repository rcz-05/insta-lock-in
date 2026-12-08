import { test } from "node:test";
import assert from "node:assert/strict";
import * as vault from "../src/vault.js";
import { handle, tick } from "../src/index.js";

const T0 = Date.UTC(2026, 11, 8, 23, 0, 0);
const H = vault.HOUR;

test("weak codes are refused", () => {
  for (const c of ["1111", "1234", "4321", "1212", "1999", "2026", "123", "12345", "abcd", 1234]) {
    assert.equal(vault.validCode(c), false, String(c));
  }
  for (const c of ["7302", "4819", "0596"]) assert.equal(vault.validCode(c), true, c);
});

test("delay defaults to 48 hours and reads VAULT_DELAY_HOURS", () => {
  assert.equal(vault.readDelay({}), 48 * H);
  assert.equal(vault.readDelay({ VAULT_DELAY_HOURS: "24" }), 24 * H);
  assert.equal(vault.readDelay({ VAULT_DELAY_HOURS: "-1" }), 48 * H);
});

test("a stored code can be replaced only during setup or after release", () => {
  const v = vault.store(null, "c1", T0);
  assert.ok(vault.store(v, "c2", T0 + 10 * 60000));
  assert.throws(() => vault.store(v, "c2", T0 + 20 * 60000));
  const released = { ...v, released_at: T0 + 50 * H };
  assert.ok(vault.store(released, "c2", T0 + 51 * H));
});

test("asking again while waiting keeps the original release time", () => {
  const v = vault.store(null, "c", T0);
  const a = vault.request(v, 48 * H, T0 + H);
  const b = vault.request(a.vault, 48 * H, T0 + 5 * H);
  assert.equal(b.started, false);
  assert.equal(b.vault.release_at, T0 + 49 * H);
});

test("cancel stops the wait; due only fires once, after the wait", () => {
  const v = vault.store(null, "c", T0);
  const asked = vault.request(v, 48 * H, T0).vault;
  assert.equal(vault.due(asked, T0 + 47 * H).due, false);
  assert.equal(vault.cancel(asked).vault.release_at, null);
  const r = vault.due(asked, T0 + 48 * H);
  assert.equal(r.due, true);
  assert.equal(vault.due(r.vault, T0 + 49 * H).due, false);
});

// Routes, with an in memory KV and a captured push log.
function setup() {
  const store = new Map();
  const pushes = [];
  const env = {
    TOKEN: "secret-123",
    BARK_KEY: "bark",
    WORKER_URL: "https://lock.example",
    VAULT_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString("base64"),
    LOCK_KV: { get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, v) },
  };
  const fetchFn = async (url, init) => {
    pushes.push(JSON.parse(init.body));
    return { ok: true };
  };
  const call = (method, path, body, now = T0) =>
    handle(
      new Request(`https://lock.example${path}`, {
        method,
        headers: { "content-type": "application/json", "x-token": "secret-123" },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
      now,
      fetchFn,
    );
  return { env, store, pushes, call, fetchFn };
}

test("vault routes need the token", async () => {
  const { env } = setup();
  const r = await handle(new Request("https://lock.example/vault"), env, T0);
  assert.equal(r.status, 401);
});

test("full cycle: set, ask, wait, receive; never stored or shown early in plain text", async () => {
  const { store, pushes, call, env, fetchFn } = setup();
  assert.equal((await call("POST", "/vault/set", { code: "1234" })).status, 400);
  const set = await call("POST", "/vault/set", { code: "7302" });
  assert.equal(set.status, 200);
  assert.ok(!(await set.text()).includes("7302"));
  assert.ok(!store.get("vault").includes("7302"));
  assert.ok(pushes.at(-1).url.endsWith("/vault?t=secret-123"));

  // Before asking, and while waiting, neither the page nor status shows it.
  assert.ok(!(await (await call("GET", "/vault")).text()).includes("7302"));
  await call("POST", "/vault/request", null, T0 + H);
  assert.equal(pushes.at(-1).title, "Passcode requested");
  assert.ok(!(await (await call("GET", "/vault", null, T0 + 20 * H)).text()).includes("7302"));
  assert.ok(!JSON.stringify(pushes).includes("7302"));

  // The cron before the time sends nothing; after it, one push with the code.
  await tick(env, T0 + 48 * H, fetchFn);
  assert.ok(!JSON.stringify(pushes).includes("7302"));
  await tick(env, T0 + 49 * H, fetchFn);
  assert.ok(pushes.at(-1).body.includes("7302"));
  const n = pushes.length;
  await tick(env, T0 + 50 * H, fetchFn);
  assert.equal(pushes.length, n);
  assert.ok((await (await call("GET", "/vault", null, T0 + 50 * H)).text()).includes("7302"));

  // Once released, a new code may be locked away.
  assert.equal((await call("POST", "/vault/set", { code: "4819" }, T0 + 51 * H)).status, 200);
  assert.ok(!(await (await call("GET", "/vault", null, T0 + 51 * H)).text()).includes("4819"));
});

test("a stored code cannot be overwritten after the setup window", async () => {
  const { call } = setup();
  await call("POST", "/vault/set", { code: "7302" });
  assert.equal((await call("POST", "/vault/set", { code: "4819" }, T0 + 5 * 60000)).status, 200);
  assert.equal((await call("POST", "/vault/set", { code: "0596" }, T0 + 30 * 60000)).status, 400);
});

test("cancel keeps it locked and the cron never sends it", async () => {
  const { call, env, fetchFn, pushes } = setup();
  await call("POST", "/vault/set", { code: "7302" });
  await call("POST", "/vault/request", null, T0);
  await call("POST", "/vault/cancel", null, T0 + H);
  await tick(env, T0 + 60 * H, fetchFn);
  assert.ok(!JSON.stringify(pushes).includes("7302"));
});
