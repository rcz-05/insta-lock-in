// Vault page served at GET /vault. Pure: takes what the page may show and
// returns HTML. The passcode is only passed in once it has been released.

import { when } from "./vault.js";

const esc = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function hoursLeft(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.ceil((ms % 3600000) / 60000);
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

function body(v, code, delayHours, now) {
  if (!v.stored) {
    return `<h1>Passcode vault</h1><p class="lead">Nothing is stored yet. Run the vault setup on the Mac.</p>`;
  }
  if (v.released) {
    return `<h1>Your passcode</h1>
<p class="code">${esc(code)}</p>
<p class="lead">When you are done, lock it away again: on the Mac, run the vault setup and change the Screen Time passcode to the new code it shows.</p>`;
  }
  if (v.waiting) {
    return `<h1>On its way</h1>
<p class="lead">Your passcode arrives ${esc(when(v.release_at))}, in about ${esc(hoursLeft(v.left_ms))}. It comes as a push and shows on this page.</p>
<p class="lead">If the urge has passed, cancel. You can always ask again later.</p>
<button data-go="cancel">Cancel, I don't need it</button>
<p id="msg" class="lead" role="status"></p>`;
  }
  return `<h1>Passcode vault</h1>
<p class="lead">Your Screen Time passcode is locked away. If you truly need it, ask below. It arrives ${esc(
    delayHours,
  )} hours after you ask, and you can cancel any time before then.</p>
<button data-go="request" data-confirm="Start the ${esc(delayHours)} hour wait for your passcode?">Ask for my passcode</button>
<p id="msg" class="lead" role="status"></p>`;
}

const SCRIPT = `
document.querySelectorAll("button[data-go]").forEach((b) => b.addEventListener("click", async () => {
  if (b.dataset.confirm && !confirm(b.dataset.confirm)) return;
  const msg = document.getElementById("msg");
  const t = new URLSearchParams(location.search).get("t") || "";
  b.disabled = true;
  msg.textContent = "Sending...";
  try {
    const r = await fetch("/vault/" + b.dataset.go, { method: "POST", headers: { "x-token": t } });
    if (!r.ok) throw new Error("failed");
    location.reload();
  } catch {
    b.disabled = false;
    msg.textContent = "Could not reach the vault. Check your connection and try again.";
  }
}));
`;

export function renderVault(v, code, delayHours, now) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Passcode vault</title>
<style>
:root { --bg: #f6f6f4; --fg: #1a1a1a; --muted: #666; --accent: #d9453b; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #111; --fg: #f1f1f1; --muted: #9a9a9a; --accent: #ff5a4f; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 17px/1.45 -apple-system, system-ui, sans-serif; }
main { max-width: 480px; margin: 0 auto; padding: 32px 16px 48px; }
h1 { font-size: 28px; margin: 0 0 6px; }
.lead { color: var(--muted); margin: 0 0 20px; }
.code { font-size: 56px; font-weight: 700; letter-spacing: 12px; margin: 12px 0 20px; font-variant-numeric: tabular-nums; }
button { width: 100%; margin-top: 10px; padding: 16px; font-size: 19px; font-weight: 600; border: 0;
  border-radius: 14px; background: var(--accent); color: #fff; }
</style>
</head>
<body>
<main>
${body(v, code, delayHours, now)}
</main>
<script>${SCRIPT}</script>
</body>
</html>`;
}
