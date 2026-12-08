// Lock a new Screen Time passcode away in the vault. Run it yourself in the
// Terminal app:  cd ~/Documents/insta-lock-in/worker && npm run vault
//
// It makes a random 4 digit code, stores it (encrypted) in the Worker FIRST,
// and only then shows it, full screen, while you type it into the iPhone.
// Pressing Enter wipes it from the screen and the scrollback. The code is
// never written to a file, a log, or shell history.

import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { validCode } from "./src/vault.js";

const WORKER = "https://insta-lock-in.rayancaszou.workers.dev";
const token = readFileSync(new URL("../.secrets/token", import.meta.url), "utf8").trim();

// Only ever show the code on a real screen, never into a pipe or a log
// (which also means an AI assistant running commands can never see it).
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.log("Run this yourself in the Terminal app, not through another program.");
  process.exit(1);
}

const call = async (method, path, body) => {
  const r = await fetch(`${WORKER}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-token": token },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? `the vault answered ${r.status}`);
  return data;
};

let code;
do code = String(randomInt(0, 10000)).padStart(4, "0");
while (!validCode(code));

try {
  await call("POST", "/vault/set", { code });
} catch (err) {
  console.log(`Nothing changed: ${err.message}.`);
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ALT_ON = "\x1b[?1049h\x1b[2J\x1b[H";
const ALT_OFF = "\x1b[2J\x1b[3J\x1b[H\x1b[?1049l";
let shown = false;
// If the window is closed or Ctrl+C is pressed, still wipe the code.
process.on("exit", () => shown && process.stdout.write(ALT_OFF));
process.on("SIGINT", () => process.exit(130));

shown = true;
process.stdout.write(ALT_ON);
process.stdout.write(`
  Your new Screen Time passcode is stored in the vault.

        ${code.split("").join("   ")}

  On your iPhone, type it when asked, then type it again to confirm.
  Do not write it down.

  Press Enter here once the iPhone has taken it. The code disappears.
`);
await rl.question("");
code = null;
process.stdout.write(ALT_OFF);
shown = false;
rl.close();

console.log(`Done. The code is off the screen and only the vault has it.
If the iPhone did not take it, run this again within 15 minutes for a new one.
Your phone has a push "Passcode locked away": tap it any time to open the vault.`);
process.exit(0);
