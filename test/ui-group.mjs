// Headless check of group texts in the web client (demo mode). CHROME=/path/to/chrome node ui-group.mjs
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
try {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 }, deviceScaleFactor: 1, colorScheme: "dark" });
  const p = await ctx.newPage();
  p.on("pageerror", e => errors.push("pageerror: " + e.message));
  p.on("console", m => { if (m.type() === "error") errors.push("console: " + m.text()); });
  await p.goto(base + "/");
  await p.click("#demoBtn");
  await p.waitForSelector(".thread-item");
  const item = p.locator(".thread-item", { hasText: "Sam, Jordan, Ava" });
  check(await item.count() === 1, "one group thread named 'Sam, Jordan, Ava'");
  check((await item.textContent()).includes("Sam: lol bet"), "snippet shows the sender ('Sam: lol bet')");
  check(await item.locator(".avatar.group").count() === 1, "group icon on the thread");
  await item.click();
  await p.waitForSelector(".msg .sender");
  const senders = await p.locator(".msg .sender").allTextContents();
  check(senders.includes("Sam Carter") && senders.includes("Ava Nguyen") && senders.includes("Jordan Lee"), "sender labels above incoming bubbles: " + senders.join(" / "));
  check((await p.textContent("#threadSub")).includes("Jordan Lee"), "header lists the members");
  await p.screenshot({ path: path.join(SHOTS, "web-group-thread.png") });
  await p.fill("#msgInput", "see you saturday");
  await p.press("#msgInput", "Enter");
  await p.waitForTimeout(9000);
  const items = await p.locator("#threadList .thread-item").count();
  check((await p.locator(".msg.out .bubble", { hasText: "see you saturday" }).count()) === 1, "reply shows in the group thread");
  check((await p.locator(".msg.in").last().textContent()).length > 0, "a member answered in the same thread");
  // new group from chips
  await p.click("#newBtn");
  await p.fill("#toInput", "Coach");
  await p.locator("#toSuggest .thread-item").first().click();
  await p.fill("#toInput", "Grandma");
  await p.locator("#toSuggest .thread-item").first().click();
  check(await p.locator("#toChips .chip").count() === 2, "two recipient chips");
  check((await p.textContent("#toDone")).includes("group of 2"), "Next button says group of 2");
  await p.screenshot({ path: path.join(SHOTS, "web-group-new.png") });
  await p.fill("#msgInput", "family + coach test");
  await p.click("#sendBtn");
  await p.waitForTimeout(1500);
  check((await p.textContent("#threadName")) === "Coach, Grandma", "new group thread opened: " + await p.textContent("#threadName"));
  const names = await p.locator("#threadList .thread-item .name").allTextContents();
  check(names.filter(n => n === "Coach, Grandma").length === 1 && names.length === items + 1, "exactly one new thread in the list: " + names.join(" / ") + " (was " + items + ")");
  check(errors.length === 0, "no page errors " + errors.join("; "));
  console.log(`ui-group: ${ok} checks passed`);
} finally { await browser.close(); relay.close && relay.close(); }
process.exit(0);
