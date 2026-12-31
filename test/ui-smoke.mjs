// Headless-browser smoke test of the web client: demo mode + real pairing against the mock relay.
// Needs playwright-core + a Chromium (set CHROME=/path/to/chrome or headless_shell). Screenshots -> ../screenshots/
import { chromium } from "playwright-core";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, startFakeWatch } from "./mock-relay.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(here, "..", "screenshots");
await mkdir(SHOTS, { recursive: true });
const relay = await startRelay({ port: 0 });
const base = `http://127.0.0.1:${relay.port}`;
// Remote runs in a sandbox may need the egress proxy (HTTPS_PROXY with credentials).
const proxyOpt = (() => {
  if (!process.env.RELAY_URL || !process.env.HTTPS_PROXY) return undefined;
  const u = new URL(process.env.HTTPS_PROXY);
  return { server: `${u.protocol}//${u.host}`, username: decodeURIComponent(u.username), password: decodeURIComponent(u.password), bypass: "127.0.0.1,localhost" };
})();
const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ["--no-sandbox"], proxy: proxyOpt });
const errors = [];
let ok = 0; const check = (cond, msg) => { if (!cond) throw new Error("FAILED: " + msg); ok++; console.log("  ✓ " + msg); };

async function page(viewport, mobile) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile, colorScheme: "dark" });
  const p = await ctx.newPage();
  p.on("pageerror", e => errors.push("pageerror: " + e.message));
  p.on("console", m => { if (m.type() === "error") errors.push("console: " + m.text()); });
  return p;
}
const shot = (p, name) => p.screenshot({ path: path.join(SHOTS, name + ".png") });

try {
  console.log("Demo mode — phone (412x869, like a OnePlus 6T)");
  const p = await page({ width: 412, height: 869 }, true);
  await p.goto(base + "/");
  await p.waitForSelector("#onboard:not([hidden])");
  await shot(p, "01-onboard-phone");
  await p.click("#demoBtn");
  await p.waitForSelector(".thread-item");
  check(await p.locator(".thread-item").count() >= 6, "demo conversations listed");
  check((await p.textContent("#connPill")).includes("Demo"), "demo pill shown");
  await p.waitForTimeout(300);
  await shot(p, "02-list-phone");
  await p.click(".thread-item >> text=Mom");
  await p.waitForSelector(".msg.in");
  check(await p.locator(".msg").count() >= 4, "thread messages load");
  check(await p.locator(".badge").count() === 1, "opening a thread clears its unread badge (1 left: Sam)");
  await p.fill("#msgInput", "On my way, I'll grab milk 🥛");
  check(!(await p.isDisabled("#sendBtn")), "send enabled with text");
  await p.click("#sendBtn");
  await p.waitForSelector(".msg.out.delivered >> text=grab milk", { timeout: 6000 });
  check(true, "sent message reaches Delivered");
  await shot(p, "03-thread-phone");
  await p.waitForSelector(".msg.in >> nth=-1");
  await p.waitForFunction(() => document.querySelectorAll("#messages .msg.in").length >= 4, null, { timeout: 9000 });
  check(true, "auto-reply arrives live");
  await p.goBack();
  await p.waitForSelector("#threadList .thread-item");
  check((await p.locator(".thread-item").first().textContent()).includes("Mom"), "thread moved to top after activity");
  // long message segment counter
  await p.click("#newBtn");
  await p.waitForSelector("#toInput");
  await p.fill("#toInput", "fail");
  await p.click("#toSuggest .thread-item");
  await p.fill("#msgInput", "x".repeat(170));
  check((await p.textContent("#segInfo")).startsWith("2 SMS"), "segment counter shows 2 SMS for 170 chars");
  await p.fill("#msgInput", "This one should fail");
  await p.click("#sendBtn");
  await p.waitForSelector(".msg.out.failed", { timeout: 4000 });
  check((await p.textContent(".msg.failed .err")).includes("Samsung"), "failed send shows watch error");
  await shot(p, "04-failed-phone");
  await p.goBack();
  await p.fill("#search", "jor");
  await p.waitForSelector(".section-label >> text=Contacts");
  check(await p.locator("mark").count() >= 1, "search highlights matches and lists contacts");
  await shot(p, "05-search-phone");
  await p.fill("#search", "");
  await p.click("#settingsBtn");
  await p.waitForSelector("#settings:not([hidden])"); await p.waitForTimeout(400);
  check(!(await p.textContent("#connCard")).includes("null"), "settings card has no stray values");
  await shot(p, "06-settings-phone");
  await p.click("#closeSettings");
  // number compose
  await p.click("#newBtn");
  await p.fill("#toInput", "701-555-0199");
  await p.press("#toInput", "Enter");
  await p.fill("#msgInput", "hi new number");
  await p.press("#msgInput", "Enter"); // enterSends false on touch -> newline; use button
  await p.click("#sendBtn");
  await p.waitForSelector(".msg.out.delivered >> text=hi new number", { timeout: 6000 });
  check(/#\/t\/\d+$/.test(p.url()), "new-number thread re-keyed to the watch's id: " + p.url().split("#")[1]);

  console.log("Desktop (1280x800)");
  const d = await page({ width: 1280, height: 800 }, false);
  await d.goto(base + "/");
  await d.click("#demoBtn");
  await d.waitForSelector(".thread-item");
  await d.click(".thread-item >> text=Sam Carter");
  await d.waitForSelector(".msg.in");
  await d.fill("#msgInput", "Saturday it is");
  await d.press("#msgInput", "Enter");
  await d.waitForSelector(".msg.out.delivered >> text=Saturday it is", { timeout: 6000 });
  check(true, "Enter sends on desktop; two-pane layout");
  await shot(d, "07-desktop");

  console.log("Real pairing against the mock relay + fake watch");
  const code = "7K2M-9QXA-4TPD";
  const REMOTE = process.env.RELAY_URL ? process.env.RELAY_URL.replace(/\/+$/, "") : null;
  const wsBase = REMOTE ? REMOTE.replace(/^http/, "ws") : `ws://127.0.0.1:${relay.port}`;
  if (REMOTE) console.log("  (through deployed relay " + REMOTE + ")");
  const w = await startFakeWatch({ relay: wsBase, pairCode: code });
  const r = await page({ width: 412, height: 869 }, true);
  await r.goto(base + "/");
  await r.fill("#pairCode", "7k2m9qxa4tpd");
  check((await r.inputValue("#pairCode")) === "7K2M-9QXA-4TPD", "code input auto-formats");
  await r.click(".advanced summary");
  await r.fill("#pairRelay", REMOTE || base);
  await r.click("#pairBtn");
  await r.waitForSelector("#connPill.ok", { timeout: 10000 });
  check(true, "paired: Watch connected");
  await r.waitForSelector(".thread-item");
  await r.click(".thread-item >> text=Dad");
  await r.fill("#msgInput", "relay test");
  await r.click("#sendBtn");
  await r.waitForSelector(".msg.out.delivered >> text=relay test", { timeout: 6000 });
  check(REMOTE || relay.stats.seen.every(s => !s.includes("relay test")), REMOTE ? "send delivered through deployed relay" : "relay only saw ciphertext");
  w.watch.receive("+1 218 555 0177", "live incoming via relay");
  await r.waitForSelector(".msg.in >> text=live incoming via relay", { timeout: 4000 });
  check(true, "incoming text appears live in the open thread");
  w.close();
  await r.waitForSelector("#connPill.busy", { timeout: REMOTE ? 80000 : 4000, state: "attached" });
  check((await r.textContent("#banner")).includes("Waiting for your watch"), "watch going away shows waiting banner");
  await r.goBack(); await r.waitForTimeout(200); await shot(r, "08-paired-waiting-phone");
  const w2 = await startFakeWatch({ relay: wsBase, pairCode: code });
  await r.waitForSelector("#connPill.ok", { timeout: 8000, state: "attached" });
  check(true, "watch reconnect restores connection");
  w2.close();
  await r.reload();
  await r.waitForSelector("#shell:not([hidden])");
  check(true, "pairing persists across reload");
} finally {
  await browser.close(); relay.close();
}
const real = errors.filter(e => !/favicon|ERR_CONNECTION|WebSocket/.test(e));
console.log(`\n${ok} checks passed. Console/page errors: ${real.length ? "\n" + real.join("\n") : "none"}`);
process.exit(real.length ? 1 : 0);
