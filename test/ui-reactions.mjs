// Headless check of reactions in the web client (demo mode): badges from fallback texts, the picker (right-click,
// hover button, long-press), sending and removing your own reaction, a live incoming tapback.
// CHROME=/path/to/chrome node ui-reactions.mjs
import { chromium } from "playwright-core";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay } from "./mock-relay.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(here, "..", "screenshots");
await mkdir(SHOTS, { recursive: true });
const relay = await startRelay({ port: 0 });
const base = `http://127.0.0.1:${relay.port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ["--no-sandbox"] });
const errors = [];
let ok = 0; const check = (cond, msg) => { if (!cond) throw new Error("FAILED: " + msg); ok++; console.log("  ✓ " + msg); };
const msgWith = (p, text) => p.locator(".msg", { has: p.locator(".bubble", { hasText: text }) });
try {
  // ---------- desktop ----------
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 }, deviceScaleFactor: 1, colorScheme: "dark" });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  const p = await ctx.newPage();
  p.on("pageerror", e => errors.push("pageerror: " + e.message));
  p.on("console", m => { if (m.type() === "error") errors.push("console: " + m.text()); });
  await p.goto(base + "/");
  await p.click("#demoBtn");
  await p.waitForSelector(".thread-item");
  check((await p.locator(".thread-item", { hasText: "Dad" }).textContent()).includes("Reacted ❤️ to “Filled it up"), "thread list shows a reaction as 'Reacted ❤️ to …', not the raw text");

  await p.locator(".thread-item", { hasText: "Sam, Jordan, Ava" }).click();
  await p.waitForSelector(".msg .sender");
  check(await p.locator(".bubble", { hasText: /Loved|Liked|Reacted| to “/ }).count() === 0, "no fallback texts shown as bubbles in the group");
  const who = msgWith(p, "who's coming to the scrim saturday").locator(".reactions");
  check(await who.count() === 1, "badge on 'who's coming…'");
  const whoTitle = await who.getAttribute("title");
  check(whoTitle.includes("😂 Jordan Lee") && whoTitle.includes("👍 Ava Nguyen"), "badge lists who reacted (Google 😂 from Jordan, iPhone 👍 from Ava): " + whoTitle.replace(/\n/g, " | "));
  check((await msgWith(p, "I'm in, after guitar").locator(".reactions").textContent()).includes("❤️"), "❤️ on my own message (iPhone 'Loved')");
  check((await msgWith(p, "same, I'll bring the field tiles").locator(".reactions").textContent()).includes("🔥"), "🔥 from iOS 18 'Reacted 🔥 to'");
  await p.screenshot({ path: path.join(SHOTS, "web-reactions-group.png") });

  // badge tap shows names
  await who.click();
  await p.waitForSelector(".react-pop.info");
  check((await p.textContent(".react-pop.info")).includes("Jordan Lee"), "tapping a badge lists the names");
  await p.keyboard.press("Escape");
  check(await p.locator(".react-pop").count() === 0, "Escape closes it");

  // hover button
  const lol = msgWith(p, "lol bet");
  await lol.hover(); await p.waitForTimeout(300);
  check(await lol.locator(".react-btn").evaluate(el => getComputedStyle(el).opacity) === "1", "hover shows the react button");
  await lol.locator(".react-btn").click();
  await p.waitForSelector(".react-pop.picker");
  check(await p.locator(".react-pop.picker .react-choice").count() === 9, "picker: 8 quick reactions + any emoji");
  await p.screenshot({ path: path.join(SHOTS, "web-reactions-picker.png") });
  await p.locator(".react-pop.picker .react-choice", { hasText: "👍" }).click();
  await p.waitForFunction(() => [...document.querySelectorAll(".msg")].some(m => m.textContent.includes("lol bet") && m.querySelector(".reactions .r.mine")));
  check(true, "my 👍 shows on 'lol bet' right away");
  check(await p.locator(".bubble", { hasText: " to “" }).count() === 0, "the sent reaction text is folded, not a bubble");
  await p.waitForFunction(() => (window.__tetherDemoWatch.sentGroup || []).length >= 1, null, { timeout: 5000 });
  const sent = await p.evaluate(() => (window.__tetherDemoWatch.sentGroup || []).at(-1));
  check(sent && sent.to.length === 3 && sent.body === "\u200a\u200b👍\u200b to “\u200alol bet\u200a”\u200a", "went to all 3 as a group text in Google Messages' shape");
  check((await p.locator(".thread-item", { hasText: "Sam, Jordan, Ava" }).textContent()).includes("You: Reacted 👍 to “lol bet”"), "list snippet: 'You: Reacted 👍 to “lol bet”'");

  // tap my reaction again → removal
  await p.waitForTimeout(1200);
  await lol.locator(".reactions").click();
  await p.locator(".react-who.mine").click();
  await p.waitForFunction(() => ![...document.querySelectorAll(".msg")].some(m => m.textContent.includes("lol bet") && m.querySelector(".reactions")));
  await p.waitForFunction(() => (window.__tetherDemoWatch.sentGroup || []).length >= 2, null, { timeout: 5000 });
  const rm = await p.evaluate(() => (window.__tetherDemoWatch.sentGroup || []).at(-1).body);
  check(rm === "Removed 👍 from “\u200alol bet\u200a”", "tapping my reaction sends the removal and the badge goes away");

  // right-click + any emoji
  await lol.locator(".bubble").click({ button: "right" });
  await p.waitForSelector(".react-pop.picker");
  check(await p.locator(".react-copy", { hasText: "Copy text" }).count() === 1, "right-click opens the picker (with Copy text)");
  await p.locator(".react-choice.more").click();
  await p.fill(".react-custom", "🤖");
  await p.press(".react-custom", "Enter");
  await p.waitForFunction(() => [...document.querySelectorAll(".msg")].some(m => m.textContent.includes("lol bet") && m.querySelector(".reactions")?.textContent.includes("🤖")));
  check(true, "any emoji (🤖) works");

  // live incoming tapback (demo Ava answers with an iPhone 'Loved')
  await p.click("#newBtn");
  await p.fill("#toInput", "Ava");
  await p.locator("#toSuggest .thread-item").first().click();
  await p.click("#toDone");
  await p.fill("#msgInput", "robot pics tomorrow?");
  await p.press("#msgInput", "Enter");
  await p.waitForFunction(() => [...document.querySelectorAll(".msg")].some(m => m.textContent.includes("robot pics tomorrow?") && m.querySelector(".reactions")?.textContent.includes("❤️")), null, { timeout: 15000 });
  check(await p.locator(".bubble", { hasText: "Loved" }).count() === 0, "incoming 'Loved “…”' lands as ❤️ on my message, not a bubble");
  await p.screenshot({ path: path.join(SHOTS, "web-reactions-live.png") });

  // ---------- phone: long-press ----------
  const m = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" });
  const q = await m.newPage();
  q.on("pageerror", e => errors.push("mobile pageerror: " + e.message));
  await q.goto(base + "/");
  await q.click("#demoBtn");
  await q.waitForSelector(".thread-item");
  await q.locator(".thread-item", { hasText: "Coach Rivera" }).click();
  const bub = msgWith(q, "I'll have the turn fix").locator(".bubble");
  await bub.waitFor();
  check(!(await q.locator(".react-btn").first().isVisible()), "no hover button on touch screens");
  const box = await bub.boundingBox();
  const at = { pointerType: "touch", clientX: box.x + 20, clientY: box.y + 10, bubbles: true, isPrimary: true, pointerId: 7 };
  await bub.dispatchEvent("pointerdown", at);
  await q.waitForTimeout(650);
  check(await q.locator(".react-pop.picker").count() === 1, "long-press opens the picker");
  await q.screenshot({ path: path.join(SHOTS, "web-reactions-phone.png") });
  await bub.dispatchEvent("pointerup", at);
  await q.locator(".react-pop.picker .react-choice", { hasText: "😂" }).click();
  await q.waitForFunction(() => [...document.querySelectorAll(".msg")].some(m => m.textContent.includes("turn fix") && m.querySelector(".reactions .r.mine")));
  check(true, "picked 😂 from the long-press picker");
  check((await msgWith(q, "Perfect. Also bring").locator(".reactions").textContent()).includes("‼️"), "Coach's 'Emphasized' shows ‼️");
  // a quick tap doesn't open it
  await q.click("body", { position: { x: 5, y: 700 } });
  await bub.evaluate((el, at) => new Promise(res => { // down + up 100 ms apart, timed in the page
    el.dispatchEvent(new PointerEvent("pointerdown", at)); setTimeout(() => { el.dispatchEvent(new PointerEvent("pointerup", at)); res(); }, 100);
  }), at);
  await q.waitForTimeout(500);
  check(await q.locator(".react-pop").count() === 0, "a quick tap doesn't open the picker");

  check(errors.length === 0, "no page errors " + errors.join("; "));
  console.log(`ui-reactions: ${ok} checks passed`);
} finally { await browser.close(); relay.close && relay.close(); }
process.exit(0);
