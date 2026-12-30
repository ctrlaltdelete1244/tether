// A fake watch that speaks protocol v1, used by demo mode and the tests. All data is made up (555 numbers).
import { T, STATUS, ERR, phoneKey } from "./protocol.js";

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
    messages.set(threadId, msgs);
    threads.set(threadId, { id: threadId, address, name: name || null });
  }
  return { contacts, threads, messages, nextId: id, nextTid: tid };
}

export class FakeWatch {
  constructor({ now = () => Date.now(), timers = globalThis, autoReply = true, speed = 1 } = {}) {
    this.now = now; this.timers = timers; this.autoReply = autoReply; this.speed = speed;
    Object.assign(this, seed(now()));
    this.emit = () => {};
  }
  _later(ms, fn) { this.timers.setTimeout(fn, ms * this.speed); }
  _threadSummary(th) {
    const msgs = this.messages.get(th.id) || [];
    const last = msgs[msgs.length - 1];
    return { id: th.id, address: th.address, name: th.name, snippet: last ? last.body : "", date: last ? last.date : 0,
      lastDir: last ? last.dir : null, lastStatus: last ? last.status || null : null,
      unread: msgs.filter(m => m.dir === "in" && !m.read).length };
  }
  _findThreadByAddress(addr) {
    const k = phoneKey(addr);
    for (const th of this.threads.values()) if (phoneKey(th.address) === k) return th;
    return null;
  }
  _nameFor(addr) {
    const k = phoneKey(addr);
    const c = this.contacts.find(c => c.numbers.some(n => phoneKey(n) === k));
    return c ? c.name : null;
  }
  handle(msg) {
    switch (msg.type) {
      case T.HELLO:
        this.emit({ type: T.HELLO_ACK, device: "Galaxy Watch4 (demo)", appVersion: "demo", number: "+1 218 555 0100",
          perms: { send: true, read: true, receive: true, contacts: true }, mode: "always" });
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
      default:
        this.emit({ type: T.ERROR, code: "unknown_type", message: `Unknown message type ${msg.type}`, ref: msg.type });
    }
  }
  _send({ clientMsgId, to, body }) {
    if (!to || !String(body || "").trim()) {
      this.emit({ type: T.STATUS, clientMsgId, status: STATUS.FAILED, error: { code: ERR.BAD_NUMBER, message: "Missing number or text" } });
      return;
    }
    let th = this._findThreadByAddress(to);
    if (!th) {
      th = { id: String(this.nextTid++), address: to, name: this._nameFor(to) };
      this.threads.set(th.id, th); this.messages.set(th.id, []);
    }
    const m = { id: String(this.nextId++), threadId: th.id, address: th.address, body, date: this.now(), dir: "out", status: STATUS.QUEUED, read: true };
    this.messages.get(th.id).push(m);
    this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.QUEUED, date: m.date, thread: this._threadSummary(th) });
    const fails = phoneKey(to).endsWith("0000");
    this._later(700, () => {
      if (fails) {
        m.status = STATUS.FAILED;
        m.error = { code: ERR.GENERIC_FAILURE, message: "Carrier rejected the text (RESULT_ERROR_GENERIC_FAILURE). On Galaxy Watch this can mean Samsung blocks third-party SMS." };
        this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.FAILED, error: m.error });
        return;
      }
      m.status = STATUS.SENT;
      this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.SENT });
      this._later(1400, () => {
        m.status = STATUS.DELIVERED;
        this.emit({ type: T.STATUS, clientMsgId, threadId: th.id, msgId: m.id, status: STATUS.DELIVERED });
        if (this.autoReply && th.name && REPLIES[th.name]) {
          const opts = REPLIES[th.name];
          this._later(2500 + Math.random() * 3500, () => this.receive(th.address, opts[Math.floor(Math.random() * opts.length)]));
        }
      });
    });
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
