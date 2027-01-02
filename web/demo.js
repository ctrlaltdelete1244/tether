// A fake watch that speaks protocol v1, used by demo mode and the tests. All data is made up (555 numbers).
import { T, STATUS, ERR, phoneKey, Reassembler, prepareTransfer, DEFAULT_MMS_MAX_BYTES, partsLabel, memberKey, uniqueRecipients, groupTitle } from "./protocol.js";
import { GIFEncoder, quantize, applyPalette } from "./vendor/gifenc.esm.js";
import { parseReaction } from "./reactions.js";

/** A small made-up animated GIF (a bouncing teal ball) so the demo has a picture message without shipping files. */
export function demoGif({ w = 160, h = 120, frames = 12, hue = 0 } = {}) {
  const enc = GIFEncoder(); let pal = null;
  for (let f = 0; f < frames; f++) {
    const px = new Uint8ClampedArray(w * h * 4);
    const t = f / frames, cx = 20 + t * (w - 40), cy = h - 22 - Math.abs(Math.sin(t * Math.PI * 2)) * (h - 50);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, d = Math.hypot(x - cx, y - cy);
      const sky = 40 + y * 0.6;
      if (d < 14) { px[i] = 45 + hue; px[i + 1] = 212; px[i + 2] = 191; }
      else if (y > h - 9) { px[i] = 60; px[i + 1] = 70; px[i + 2] = 84; }
      else { px[i] = 20 + hue / 3; px[i + 1] = 24; px[i + 2] = sky; }
      px[i + 3] = 255;
    }
    if (!pal) pal = quantize(px, 32);
    enc.writeFrame(applyPalette(px, pal), w, h, { palette: f === 0 ? pal : undefined, delay: 70 });
  }
  enc.finish();
  return enc.bytes();
}

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;

export const DEMO_CONTACTS = [
  { name: "Mom", numbers: ["+1 218 555 0142"] },
  { name: "Dad", numbers: ["+1 218 555 0177"] },
  { name: "Sam Carter", numbers: ["+1 701 555 0119"] },
  { name: "Jordan Lee", numbers: ["+1 218 555 0163", "+1 218 555 0164"] },
  { name: "Coach Rivera", numbers: ["+1 701 555 0188"] },
  { name: "Ava Nguyen", numbers: ["+1 218 555 0105"] },
  { name: "Grandma", numbers: ["+1 218 555 0121"] },
  { name: "Failure Test (always fails)", numbers: ["+1 555 555 0000"] },
];

const REPLIES = {
  "Mom": ["Ok! Love you 💛", "Sounds good. Be safe.", "Did you eat yet?", "Call me when you're done."],
  "Dad": ["👍", "Got it.", "Roger that. See you at 5.", "Bring the battery charger please."],
  "Sam Carter": ["lol yes", "bet", "wait what", "omw", "that's actually insane"],
  "Jordan Lee": ["Sure thing!", "Can we push it to 7?", "haha nice", "Sending the file now"],
  "Coach Rivera": ["Great work. Push the code tonight and we'll test Thursday.", "Bring the field tiles.", "Copy."],
  "Ava Nguyen": ["yesss", "omg same", "ok see u there!"],
  "Grandma": ["Thank you dear!! ❤️❤️", "Who is this", "Ok sweetie"],
};

function seed(now) {
  const t = (ago) => now - ago;
  const convo = [
    ["Mom", [
      ["in", "Are you working tonight?", t(2 * DAY + 3 * HOUR)],
      ["out", "Yeah 6 to 10", t(2 * DAY + 3 * HOUR - 4 * MIN)],
      ["in", "Ok. Dinner will be in the fridge.", t(2 * DAY + 2 * HOUR)],
      ["in", "Can you pick up milk on the way home?", t(14 * MIN)],
    ], 1],
    ["Coach Rivera", [
      ["in", "Reminder: robotics Thursday 3–5. We're testing the new autonomous route.", t(DAY + 5 * HOUR)],
      ["out", "I'll have the turn fix pushed by then", t(DAY + 4 * HOUR)],
      ["in", "Perfect. Also bring the spare battery.", t(DAY + 4 * HOUR - 10 * MIN)],
      ["out", "Will do 👍", t(DAY + 4 * HOUR - 8 * MIN)],
      ["in", "Emphasized “Perfect. Also bring the spare battery.”", t(DAY + 4 * HOUR - 11 * MIN)],
    ], 0],
    ["Sam Carter", [
      ["in", "did you see the match last night", t(3 * HOUR + 20 * MIN)],
      ["out", "YES that last 10 seconds was unreal", t(3 * HOUR + 18 * MIN)],
      ["in", "we have to scrim them next week", t(3 * HOUR + 15 * MIN)],
      ["out", "for sure. Saturday after guitar?", t(3 * HOUR + 2 * MIN)],
      ["in", "works for me 🔥", t(2 * HOUR + 55 * MIN)],
    ], 1],
    ["Dad", [
      ["out", "Can I take the car to practice?", t(5 * DAY)],
      ["in", "Yes. Gas is low.", t(5 * DAY - 30 * MIN)],
      ["out", "Filled it up 👍", t(4 * DAY + 20 * HOUR)],
      ["in", "Loved “Filled it up 👍”", t(4 * DAY + 20 * HOUR - 5 * MIN)], // iPhone tapback → ❤️ badge
    ], 0],
    ["Jordan Lee", [
      ["in", "Here's the long message test so you can see how wrapping looks on the watch number side of things. It should split into multiple SMS segments when sent from the watch, and the app shows the segment count while you type.", t(6 * DAY)],
      ["out", "Looks good on my end", t(6 * DAY - 15 * MIN)],
    ], 0],
    [null, [
      ["in", "Your verification code is 482913. Don't share it with anyone.", t(9 * DAY)],
    ], 0, "72975"],
  ];
  const contacts = DEMO_CONTACTS.map(c => ({ ...c }));
  const threads = new Map(), messages = new Map();
  let id = 100, tid = 1;
  for (const [name, list, unread, addr] of convo) {
    const c = name && contacts.find(x => x.name === name);
    const address = addr || c.numbers[0];
    const threadId = String(tid++);
    const msgs = list.map(([dir, body, date]) => ({ id: String(id++), threadId, address, body, date, dir,
      status: dir === "out" ? STATUS.DELIVERED : undefined, read: dir === "out" ? true : undefined }));
    // mark the last `unread` incoming messages as unread
    let left = unread;
    for (let i = msgs.length - 1; i >= 0 && left > 0; i--) if (msgs[i].dir === "in") { msgs[i].read = false; left--; }
    for (const m of msgs) if (m.dir === "in" && m.read === undefined) m.read = true;
    if (name === "Sam Carter") msgs.splice(3, 0, { id: String(id++), threadId, address, body: "us after that last match", date: t(3 * HOUR + 17 * MIN), dir: "in", read: true,
      parts: [{ id: "demo-gif-1", mime: "image/gif", width: 160, height: 120, size: 9000 }] });
    messages.set(threadId, msgs);
    threads.set(threadId, { id: threadId, address, name: name || null });
  }
  // a group text (all group messages are MMS on a real watch)
  {
    const members = ["Sam Carter", "Jordan Lee", "Ava Nguyen"].map(n => contacts.find(c => c.name === n).numbers[0]);
    const threadId = String(tid++);
    const g = [
      [0, "who's coming to the scrim saturday", t(5 * HOUR + 10 * MIN)],
      [2, "me!! after 2 though", t(5 * HOUR + 2 * MIN)],
      [-1, "I'm in, after guitar", t(4 * HOUR + 50 * MIN)],
      [1, "same, I'll bring the field tiles", t(55 * MIN)],
      [0, "lol bet", t(41 * MIN)],
      // reactions arrive as texts in three phones' formats; the app folds them into badges
      [2, "Loved “I'm in, after guitar”", t(4 * HOUR + 45 * MIN)],
      [1, "\u200a\u200b😂\u200b to “\u200awho's coming to the scrim saturday\u200a”\u200a", t(54 * MIN)],
      [2, "Liked “who's coming to the scrim saturday”", t(53 * MIN)],
      [0, "Reacted 🔥 to “same, I'll bring the field tiles”", t(50 * MIN)],
    ].sort((a, b) => a[2] - b[2]);
    messages.set(threadId, g.map(([who, body, date], i) => who < 0
      ? { id: "mms:" + (id++), threadId, address: members[0], body, date, dir: "out", status: STATUS.SENT, read: true, kind: "mms", group: true }
      : { id: "mms:" + (id++), threadId, address: members[who], body, date, dir: "in", read: true, kind: "mms", group: true,
          from: { address: members[who], name: contacts.find(c => c.numbers[0] === members[who]).name } }));
    threads.set(threadId, { id: threadId, address: members[0], name: null, isGroup: true, addresses: members });
  }
  return { contacts, threads, messages, nextId: id, nextTid: tid };
}

export class FakeWatch {
  constructor({ now = () => Date.now(), timers = globalThis, autoReply = true, speed = 1, mmsMaxBytes = DEFAULT_MMS_MAX_BYTES, mms = true } = {}) {
    this.now = now; this.timers = timers; this.autoReply = autoReply; this.speed = speed;
    this.mmsMaxBytes = mmsMaxBytes; this.mms = mms;
    Object.assign(this, seed(now()));
    this.emit = () => {};        // (payload, toClientId?) → client(s)
    this.emitBinary = () => {};  // (chunkPlain, toClientId?) → client(s)
    this.media = new Map();      // partId -> {bytes, mime} (lazily made for demo pictures)
    this.re = new Reassembler();
    this.mmsWaiting = new Map(); // clientMsgId -> {msg, done:Map(xfer->bytes)}
    this.sentMms = [];           // what "went out", for tests: {to, body, parts:[{mime, bytes}]}
    this.mediaRequests = [];
  }
  _later(ms, fn) { this.timers.setTimeout(fn, ms * this.speed); }
  _threadSummary(th) {
    const msgs = this.messages.get(th.id) || [];
    const last = msgs[msgs.length - 1];
    const group = th.isGroup ? { isGroup: true, addresses: th.addresses, names: th.addresses.map(a => this._nameFor(a)), name: groupTitle(th.addresses.map(a => this._nameFor(a) || a)),
      lastFrom: last && last.dir === "in" && last.from ? last.from : null } : {};
    return { ...group, id: th.id, address: th.address, name: group.name || th.name, snippet: last ? (last.body || (last.parts ? partsLabel(last.parts) : "")) : "", date: last ? last.date : 0,
      lastDir: last ? last.dir : null, lastStatus: last ? last.status || null : null,
      unread: msgs.filter(m => m.dir === "in" && !m.read).length };
  }
  _findThreadByAddress(addr) {
    if (Array.isArray(addr)) {
      const list = uniqueRecipients(addr);
      if (list.length === 1) return this._findThreadByAddress(list[0]);
      const k = memberKey(list);
      for (const th of this.threads.values()) if (th.isGroup && memberKey(th.addresses) === k) return th;
      return null;
    }
    const k = phoneKey(addr);
    for (const th of this.threads.values()) if (!th.isGroup && phoneKey(th.address) === k) return th;
    return null;
  }
  _newThread(to) {
    const list = Array.isArray(to) ? uniqueRecipients(to) : [to];
    const th = list.length > 1 ? { id: String(this.nextTid++), address: list[0], name: null, isGroup: true, addresses: list }
      : { id: String(this.nextTid++), address: list[0], name: this._nameFor(list[0]) };
    this.threads.set(th.id, th); this.messages.set(th.id, []);
    return th;
  }
  _nameFor(addr) {
    const k = phoneKey(addr);
    const c = this.contacts.find(c => c.numbers.some(n => phoneKey(n) === k));
    return c ? c.name : null;
  }
  handle(msg, from) {
    switch (msg.type) {
      case T.HELLO:
        this.emit({ type: T.HELLO_ACK, device: "Galaxy Watch4 (demo)", appVersion: "demo", number: "+1 218 555 0100",
          perms: { send: true, read: true, receive: true, contacts: true }, mode: "always",
          ...(this.mms ? { features: ["mms", "group"], mms: { maxBytes: this.mmsMaxBytes, source: "demo" } } : {}) }, from);
        this.emit({ type: T.WATCH_STATUS, battery: 64, network: "LTE", sending: "ok" });
        break;
      case T.SYNC_REQUEST: {
        const threads = [...this.threads.values()].map(t => this._threadSummary(t)).sort((a, b) => b.date - a.date).slice(0, msg.limit || 50);
        this.emit({ type: T.SYNC, threads });
        break;
      }
      case T.CONTACTS_REQUEST:
        this.emit({ type: T.CONTACTS, contacts: this.contacts.map(c => ({ name: c.name, numbers: c.numbers })) });
        break;
      case T.THREAD_REQUEST: {
        const all = this.messages.get(msg.threadId) || [];
        let list = msg.before ? all.filter(m => m.date < msg.before) : all;
        const limit = msg.limit || 50;
        const hasMore = list.length > limit;
        list = list.slice(-limit);
        this.emit({ type: T.THREAD, threadId: msg.threadId, messages: list.map(m => ({ ...m })), hasMore });
        break;
      }
      case T.MARK_READ:
        for (const m of this.messages.get(msg.threadId) || []) m.read = true;
        break;
      case T.SEND: this._send(msg); break;
      case T.MMS_SEND: this._mmsSend(msg); break;
      case T.MEDIA_REQUEST: this._media(msg, from); break;
      default:
        this.emit({ type: T.ERROR, code: "unknown_type", message: `Unknown message type ${msg.type}`, ref: msg.type });
    }
  }
  _send({ clientMsgId, to, body }) {
    if (!to || !String(body || "").trim()) {
      this.emit({ type: T.STATUS, clientMsgId, status: STATUS.FAILED, error: { code: ERR.BAD_NUMBER, message: "Missing number or text" } });
      return;
    }
    const th = this._findThreadByAddress(to) || this._newThread(to);
    const m = { id: (th.isGroup ? "mms:" : "") + String(this.nextId++), threadId: th.id, address: th.address, body, date: this.now(), dir: "out", status: STATUS.QUEUED, read: true };
    if (th.isGroup) { m.kind = "mms"; m.group = true; this.sentGroup = (this.sentGroup || []).concat([{ to: [...th.addresses], body }]); }
    this.messages.get(th.id).push(m);
    this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.QUEUED, date: m.date, thread: this._threadSummary(th) });
    const fails = (Array.isArray(to) ? to : [to]).some(a => phoneKey(a).endsWith("0000"));
    this._later(700, () => {
      if (fails) {
        m.status = STATUS.FAILED;
        m.error = { code: ERR.GENERIC_FAILURE, message: "Carrier rejected the text (RESULT_ERROR_GENERIC_FAILURE). On Galaxy Watch this can mean Samsung blocks third-party SMS." };
        this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.FAILED, error: m.error });
        return;
      }
      m.status = STATUS.SENT;
      this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.SENT });
      if (th.isGroup) { // MMS: no delivery reports; someone in the group answers
        if (this.autoReply && !parseReaction(body)) this._later(2500 + Math.random() * 2500, () => {
          const who = th.addresses[Math.floor(Math.random() * th.addresses.length)];
          const opts = REPLIES[this._nameFor(who)] || ["😂", "ok!"];
          this.receiveGroup(th.addresses, who, opts[Math.floor(Math.random() * opts.length)]);
        });
        return;
      }
      this._later(1400, () => {
        m.status = STATUS.DELIVERED;
        this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.DELIVERED });
        if (this.autoReply && th.name === "Ava Nguyen" && !parseReaction(body)) { // Ava "has an iPhone": she tapbacks
          this._later(2000, () => this.receive(th.address, `Loved “${body}”`));
        } else if (this.autoReply && th.name && REPLIES[th.name] && !parseReaction(body)) {
          const opts = REPLIES[th.name];
          this._later(2500 + Math.random() * 3500, () => this.receive(th.address, opts[Math.floor(Math.random() * opts.length)]));
        }
      });
    });
  }
  // ---------- pictures ----------
  async handleBinary(plain) {
    const done = await this.re.add(plain).catch(() => null);
    if (done) this._xferDone(done);
  }
  async _mmsSend(msg) {
    const atts = msg.attachments || [];
    if (!atts.length) return this._send(msg);
    const total = atts.reduce((n, a) => n + (a.size || 0), 0);
    if (total > this.mmsMaxBytes) {
      this.emit({ type: T.STATUS, clientMsgId: msg.clientMsgId, status: STATUS.FAILED, error: { code: ERR.MMS_TOO_BIG, message: `The pictures are ${Math.round(total / 1024)} KB; the carrier allows ${Math.round(this.mmsMaxBytes / 1024)} KB.` } });
      return;
    }
    const w = { msg, done: new Map() };
    this.mmsWaiting.set(msg.clientMsgId, w);
    for (const a of atts) { const d = await this.re.expect({ ...a, clientMsgId: msg.clientMsgId }).catch(() => null); if (d) this._xferDone(d); }
  }
  _xferDone({ meta, bytes }) {
    for (const w of this.mmsWaiting.values()) {
      if (!w.msg.attachments.some(a => a.xfer === meta.xfer)) continue;
      w.done.set(meta.xfer, bytes);
      if (w.done.size === w.msg.attachments.length) { this.mmsWaiting.delete(w.msg.clientMsgId); this._mmsGo(w); }
      return;
    }
  }
  _mmsGo({ msg, done }) {
    const { clientMsgId, to, body } = msg;
    const th = this._findThreadByAddress(to) || this._newThread(to);
    const parts = msg.attachments.map((a, i) => {
      const id = "p" + (this.nextId) + "_" + i;
      this.media.set(id, { bytes: done.get(a.xfer), mime: a.mime });
      return { id, mime: a.mime, size: a.size, width: a.width, height: a.height };
    });
    const m = { id: "mms:" + (this.nextId++), threadId: th.id, address: th.address, body: body || "", date: this.now(), dir: "out", status: STATUS.QUEUED, read: true, parts };
    this.messages.get(th.id).push(m);
    this.sentMms.push({ to, body, parts: msg.attachments.map(a => ({ mime: a.mime, bytes: done.get(a.xfer) })) });
    this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.QUEUED, date: m.date, thread: this._threadSummary(th) });
    const fails = (Array.isArray(to) ? to : [to]).some(a => phoneKey(a).endsWith("0000"));
    this._later(900, () => {
      if (fails) {
        m.status = STATUS.FAILED; m.error = { code: ERR.MMS_NO_DATA, message: "The watch couldn't reach the carrier's picture-message server (mobile data off?)." };
        this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.FAILED, error: m.error });
        return;
      }
      m.status = STATUS.SENT;
      this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.SENT });
      if (this.autoReply && th.name && REPLIES[th.name]) this._later(2500, () => this.receiveMms(th.address, "haha 😂", [{ bytes: demoGif({ hue: 120 }), mime: "image/gif", width: 160, height: 120 }]));
    });
  }
  async _media({ reqId, partId, variant }, from) {
    this.mediaRequests.push({ partId, variant });
    let e = this.media.get(partId);
    if (!e && partId === "demo-gif-1") { e = { bytes: demoGif(), mime: "image/gif" }; this.media.set(partId, e); }
    if (!e) { this.emit({ type: T.MEDIA_ERROR, reqId, partId, code: "not_found", message: "That picture isn't on the watch anymore." }, from); return; }
    const { meta, chunks } = await prepareTransfer(e.bytes, { reqId, partId, variant, mime: e.mime });
    this.emit({ type: T.MEDIA_START, ...meta }, from);
    for (const c of chunks) await this.emitBinary(c, from);
  }
  /** Simulate an incoming picture message. parts: [{bytes, mime, width?, height?}] */
  receiveMms(address, body, parts) {
    let th = this._findThreadByAddress(address);
    if (!th) { th = { id: String(this.nextTid++), address, name: this._nameFor(address) }; this.threads.set(th.id, th); this.messages.set(th.id, []); }
    const n = this.nextId++;
    const ps = parts.map((p, i) => { const id = `in${n}_${i}`; this.media.set(id, { bytes: p.bytes, mime: p.mime }); return { id, mime: p.mime, size: p.bytes.length, width: p.width, height: p.height }; });
    const m = { id: "mms:" + n, threadId: th.id, address: th.address, body: body || "", date: this.now(), dir: "in", read: false, parts: ps };
    this.messages.get(th.id).push(m);
    this.emit({ type: T.INCOMING, message: { ...m }, thread: this._threadSummary(th) });
  }
  /** Simulate an incoming group message from `from` to everyone in `members` (MMS; text-only is fine). */
  receiveGroup(members, from, body, parts = []) {
    const th = this._findThreadByAddress(members) || this._newThread(members);
    const n = this.nextId++;
    const ps = parts.map((p, i) => { const id = `in${n}_${i}`; this.media.set(id, { bytes: p.bytes, mime: p.mime }); return { id, mime: p.mime, size: p.bytes.length, width: p.width, height: p.height }; });
    const m = { id: "mms:" + n, threadId: th.id, address: from, body: body || "", date: this.now(), dir: "in", read: false, kind: "mms", group: true,
      from: { address: from, name: this._nameFor(from) }, ...(ps.length ? { parts: ps } : {}) };
    this.messages.get(th.id).push(m);
    this.emit({ type: T.INCOMING, message: { ...m }, thread: this._threadSummary(th) });
  }
  /** Simulate an incoming SMS. */
  receive(address, body) {
    let th = this._findThreadByAddress(address);
    if (!th) { th = { id: String(this.nextTid++), address, name: this._nameFor(address) }; this.threads.set(th.id, th); this.messages.set(th.id, []); }
    const m = { id: String(this.nextId++), threadId: th.id, address: th.address, body, date: this.now(), dir: "in", read: false };
    this.messages.get(th.id).push(m);
    this.emit({ type: T.INCOMING, message: { ...m }, thread: this._threadSummary(th) });
  }
}
