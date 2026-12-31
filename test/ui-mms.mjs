// Headless-browser test of pictures & GIFs: attach / paste / drop, shrink to the MMS limit, send through the mock relay
// to the Node fake watch, receive a picture, history thumbnails, full-size viewer.  CHROME=/path/to/chrome node ui-mms.mjs
import { chromium } from "playwright-core";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, startFakeWatch } from "./mock-relay.mjs";
import { makeAnimatedGif, makePhotoPng } from "./gif-fixtures.mjs";
import { decodeGif, attachmentBudget } from "../web/imaging.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(here, "..", "screenshots", "mms");
await mkdir(SHOTS, { recursive: true });
const relay = await startRelay({ port: 0 });
const base = `http://127.0.0.1:${relay.port}`;
const MAX = 300 * 1024;
const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ["--no-sandbox"] });
const errors = [];
let ok = 0; const check = (cond, msg) => { if (!cond) throw new Error("FAILED: " + msg); ok++; console.log("  ✓ " + msg); };
const shot = (p, name) => p.screenshot({ path: path.join(SHOTS, name + ".png") });

const photo = await makePhotoPng({ w: 1600, h: 1200 });
const bigGif = Buffer.from(makeAnimatedGif({ w: 320, h: 240, frames: 24 }));
const smallGif = Buffer.from(makeAnimatedGif({ w: 140, h: 100, frames: 8, noise: 20, seed: 11 }));
console.log(`fixtures: photo PNG ${Math.round(photo.length / 1024)} KB, GIF ${Math.round(bigGif.length / 1024)} KB`);

async function page(viewport, mobile) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile, colorScheme: "dark" });
  const p = await ctx.newPage();
  p.on("pageerror", e => errors.push("pageerror: " + e.message));
  p.on("console", m => { if (m.type() === "error") errors.push("console: " + m.text()); });
  return p;
}

try {
  const code = "7K2M-9QXA-4TPD";
  const w = await startFakeWatch({ relay: `ws://127.0.0.1:${relay.port}`, pairCode: code, autoReply: false, mmsMaxBytes: MAX });
  const p = await page({ width: 1280, height: 860 }, false);
  await p.goto(base + "/");
  await p.fill("#pairCode", code);
  await p.click(".advanced summary"); await p.fill("#pairRelay", base);
  await p.click("#pairBtn");
  await p.waitForSelector("#connPill.ok", { timeout: 10000 });
  await p.click(".thread-item >> text=Mom");
  await p.waitForSelector(".msg.in");

  console.log("Send a big photo (PNG → JPEG under the limit)");
  await p.setInputFiles("#fileInput", { name: "IMG_2041.png", mimeType: "image/png", buffer: photo });
  await p.waitForSelector(".tray-item.ready", { timeout: 20000 });
  const lbl = await p.textContent(".tray-item .lbl");
  check(/KB/.test(lbl) && parseInt(lbl) <= 300, "photo shrunk in the browser: " + lbl);
  check((await p.textContent("#segInfo")).startsWith("Picture message"), "composer shows picture-message size");
  await p.fill("#msgInput", "the robot after tonight");
  await shot(p, "01-tray-photo");
  await p.click("#sendBtn");
  await p.waitForSelector(".msg.out.sent .media img", { timeout: 15000 });
  check(true, "photo message reaches Sent with the picture inline");
  const sent1 = w.watch.sentMms[0];
  check(sent1 && sent1.parts[0].mime === "image/jpeg" && sent1.parts[0].bytes[0] === 0xff && sent1.parts[0].bytes[1] === 0xd8, "watch received a JPEG");
  const budget1 = attachmentBudget(MAX, 1, "the robot after tonight");
  check(sent1.parts[0].bytes.length <= budget1, `JPEG fits the MMS budget (${sent1.parts[0].bytes.length} ≤ ${budget1})`);
  check(sent1.body === "the robot after tonight", "caption goes in the same MMS");
  check(relay.stats.binary > 0 && relay.stats.seen.every(s => !s.includes("the robot after tonight")), "relay carried binary chunks and never saw the caption");

  console.log("Send a big animated GIF (stays animated)");
  await p.setInputFiles("#fileInput", { name: "celebrate.gif", mimeType: "image/gif", buffer: bigGif });
  await p.waitForSelector(".tray-item.ready", { timeout: 30000 });
  check(await p.locator(".tray-item .tag >> text=GIF").count() === 1, "tray marks it as an animated GIF");
  await shot(p, "02-tray-gif");
  await p.click("#sendBtn");
  await p.waitForFunction(() => window.__tether && document.querySelectorAll(".msg.out.sent .media").length >= 2, null, { timeout: 15000 });
  const sent2 = w.watch.sentMms[1];
  const dec = await decodeGif(sent2.parts[0].bytes);
  check(sent2.parts[0].mime === "image/gif" && dec.frames.length >= 2, `GIF still animated on the watch side (${dec.frames.length} frames, ${Math.round(sent2.parts[0].bytes.length / 1024)} KB)`);
  check(sent2.parts[0].bytes.length <= attachmentBudget(MAX, 1, ""), "GIF fits the MMS budget");

  console.log("Paste and drag-and-drop");
  const b64 = smallGif.toString("base64");
  await p.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const dt = new DataTransfer(); dt.items.add(new File([bytes], "pasted.gif", { type: "image/gif" }));
    document.getElementById("msgInput").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, b64);
  await p.waitForSelector(".tray-item.ready", { timeout: 10000 });
  check(await p.locator(".tray-item").count() === 1, "pasting a GIF adds it to the composer");
  await p.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const dt = new DataTransfer(); dt.items.add(new File([bytes], "dropped.gif", { type: "image/gif" }));
    const pane = document.getElementById("threadPane");
    for (const type of ["dragenter", "dragover", "drop"]) pane.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, b64);
  await p.waitForFunction(() => document.querySelectorAll(".tray-item.ready").length === 2, null, { timeout: 10000 });
  check(true, "dropping a file adds a second picture");
  check(await p.isHidden("#dropZone"), "drop overlay hides after the drop");
  await p.click(".tray-item >> nth=0 >> .rm");
  check(await p.locator(".tray-item").count() === 1, "× removes a picture before sending");
  await p.click(".tray-item .rm");
  check(await p.isHidden("#attachTray") && await p.isDisabled("#sendBtn"), "tray empty → send disabled again");
  await p.setInputFiles("#fileInput", { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await p.waitForSelector("#toast:not([hidden])");
  check((await p.textContent("#toast")).includes("pictures"), "non-picture files are refused with a message");

  console.log("Receive a picture message live + full-size viewer");
  w.watch.receiveMms("+1 218 555 0142", "look what came", [{ bytes: smallGif, mime: "image/gif", width: 140, height: 100 }]);
  await p.waitForSelector(".msg.in .media img", { timeout: 8000 });
  await p.waitForFunction(() => { const i = document.querySelector(".msg.in .media img"); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 8000 });
  check(true, "incoming GIF shows inline");
  check(w.watch.mediaRequests.some(r => r.variant === "full"), "live incoming picture is loaded full size");
  await shot(p, "03-thread-with-pictures");
  await p.click(".msg.in .media");
  await p.waitForSelector("#viewer:not([hidden]) #viewerImg[src^='blob:']");
  check((await p.textContent("#viewerInfo")).includes("GIF"), "tapping opens the full-size viewer");
  await shot(p, "04-viewer");
  await p.keyboard.press("Escape");
  check(await p.isHidden("#viewer"), "Esc closes the viewer");

  console.log("History: pictures in older messages");
  await p.click(".thread-item >> text=Sam Carter");
  await p.waitForFunction(() => { const i = document.querySelector(".msg.in .media img"); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 8000 });
  check(w.watch.mediaRequests.some(r => r.partId === "demo-gif-1"), "history picture fetched from the watch");

  console.log("Phone layout (412x869)");
  const m = await page({ width: 412, height: 869 }, true);
  await m.goto(base + "/");
  await m.click("#demoBtn");
  await m.click(".thread-item >> text=Sam Carter");
  await m.waitForFunction(() => { const i = document.querySelector(".msg.in .media img"); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 8000 });
  await m.setInputFiles("#fileInput", { name: "small.gif", mimeType: "image/gif", buffer: smallGif });
  await m.waitForSelector(".tray-item.ready", { timeout: 10000 });
  await shot(m, "05-phone-tray");
  await m.click("#sendBtn");
  await m.waitForSelector(".msg.out.sent .media img", { timeout: 8000 });
  check(true, "demo mode sends a GIF too");
  await m.waitForSelector(".msg.in >> text=haha", { timeout: 9000 });
  await m.waitForTimeout(600);
  await shot(m, "06-phone-thread");
  w.close();
} finally {
  await browser.close(); relay.close();
}
const real = errors.filter(e => !/favicon|ERR_CONNECTION|WebSocket/.test(e));
console.log(`\n${ok} checks passed. Console/page errors: ${real.length ? "\n" + real.join("\n") : "none"}`);
process.exit(real.length ? 1 : 0);
