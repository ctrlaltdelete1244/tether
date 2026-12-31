// Client-side state: threads, messages, contacts, pending sends. Pure logic (no DOM) so it can be unit tested in Node.
import { T, STATUS, phoneKey, partsLabel, memberKey, uniqueRecipients, groupTitle } from "./protocol.js";

const RANK = { sending: -1, queued: 0, sent: 1, delivered: 2 };

export class Store {
  constructor({ now = () => Date.now(), uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36), readMarks = {}, saveReadMarks = null } = {}) {
    this.now = now; this.uid = uid;
    // threadId -> date (ms) of the newest message the user has seen here. The watch can't mark texts read
    // (only the default SMS app can), so its unread counts never drop; we remember what was read ourselves.
    this.readMarks = { ...(readMarks || {}) }; this.saveReadMarks = saveReadMarks;
    this.reset();
    this.listeners = new Set();
  }
  reset() {
    this.threads = new Map();     // id -> {id, address, name, snippet, date, unread, lastDir, lastStatus, provisional?}
    this.messages = new Map();    // threadId -> [msg]
    this.loaded = new Set();      // threadIds with history fetched
    this.hasMore = new Map();
    this.contacts = [];
    this.pending = new Map();     // clientMsgId -> msg (local object, mutated in place)
    this.watch = null;            // hello.ack
    this.watchStatus = null;      // watch.status
    this.synced = false;
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(kind, data) { for (const fn of this.listeners) fn(kind, data); }

  // ---------- lookups ----------
  contactFor(address) {
    const k = phoneKey(address);
    if (!k) return null;
    return this.contacts.find(c => (c.numbers || []).some(n => phoneKey(n) === k)) || null;
  }
  nameFor(address, fallback) {
    const c = this.contactFor(address);
    return (c && c.name) || fallback || null;
  }
  /** The 1:1 thread with this number (never a group thread). */
  threadByAddress(address) {
    const k = phoneKey(address);
    for (const t of this.threads.values()) if (!isGroup(t) && phoneKey(t.address) === k) return t;
    return null;
  }
  /** The thread with exactly these people: a 1:1 thread for one address, the group thread for 2+. */
  threadByMembers(addresses) {
    const list = uniqueRecipients(addresses);
    if (list.length <= 1) return list.length ? this.threadByAddress(list[0]) : null;
    const k = memberKey(list);
    for (const t of this.threads.values()) if (isGroup(t) && memberKey(t.addresses) === k) return t;
    return null;
  }
  /** Display title: contact name / number for 1:1, "Kyle, Micah +2" for a group. */
  titleFor(t) {
    if (!t) return "Unknown";
    if (isGroup(t)) return groupTitle(t.addresses.map((a, i) => this.nameFor(a, (t.names && t.names[i]) || null) || a));
    return this.nameFor(t.address, t.name) || t.address || "Unknown";
  }
  /** Name for the sender of an incoming group message. */
  senderName(from) { return from ? (this.nameFor(from.address, from.name) || from.address || "") : ""; }
  sortedThreads() { return [...this.threads.values()].sort((a, b) => (b.date || 0) - (a.date || 0)); }
  totalUnread() { let n = 0; for (const t of this.threads.values()) n += t.unread || 0; return n; }

  // ---------- applying watch messages ----------
  /** Unread count after discounting messages already read in this browser. */
  _effectiveUnread(t, watchUnread, prevUnread = 0, isNewIncoming = false) {
    const mark = this.readMarks[t.id];
    if (!mark) return watchUnread || 0;
    if (!t.date || t.date <= mark) return 0;
    if (this.loaded.has(t.id)) return (this.messages.get(t.id) || []).filter(m => m.dir === "in" && m.date > mark).length;
    if (isNewIncoming) return Math.min(watchUnread || 0, (prevUnread || 0) + 1) || 1;
    return Math.max(1, Math.min(watchUnread || 0, prevUnread || 1));
  }
  _upsertThread(s) {
    if (!s || !s.id) return null;
    const prev = this.threads.get(s.id) || {};
    const t = { ...prev, ...s, provisional: false };
    if (typeof s.unread === "number") t.unread = this._effectiveUnread(t, s.unread, prev.unread);
    // keep a locally newer snippet (e.g. a send the watch hasn't reported yet)
    if (prev.date && s.date && prev.date > s.date) Object.assign(t, { snippet: prev.snippet, date: prev.date, lastDir: prev.lastDir, lastStatus: prev.lastStatus });
    this.threads.set(s.id, t);
    return t;
  }
  _mergeMessages(threadId, incoming) {
    const list = this.messages.get(threadId) || [];
    const byId = new Map(list.filter(m => m.id).map(m => [m.id, m]));
    for (const m of incoming) {
      const ex = byId.get(m.id);
      if (ex) Object.assign(ex, m, { status: better(ex.status, m.status) }, ex.parts && ex.parts.some(p => p.local) ? { parts: ex.parts } : {});
      else { const n = { ...m, threadId }; list.push(n); byId.set(n.id, n); }
    }
    list.sort((a, b) => a.date - b.date);
    this.messages.set(threadId, list);
    return list;
  }
  _refreshSnippet(threadId) {
    const t = this.threads.get(threadId); const list = this.messages.get(threadId);
    if (!t || !list || !list.length) return;
    const last = list[list.length - 1];
    if (!t.date || last.date >= t.date) Object.assign(t, { snippet: snippetOf(last), date: last.date, lastDir: last.dir, lastStatus: last.status || null, lastFrom: last.dir === "in" && last.from ? last.from : null });
  }
  _moveThread(fromId, toId) {
    if (fromId === toId) return;
    const from = this.messages.get(fromId) || [];
    for (const m of from) m.threadId = toId;
    const to = this.messages.get(toId) || [];
    this.messages.set(toId, [...to, ...from].sort((a, b) => a.date - b.date));
    this.messages.delete(fromId);
    const old = this.threads.get(fromId);
    this.threads.delete(fromId);
    if (!this.threads.has(toId) && old) this.threads.set(toId, { ...old, id: toId, provisional: false });
    this.emit("rekey", { from: fromId, to: toId });
  }

  apply(msg) {
    switch (msg.type) {
      case T.HELLO_ACK: this.watch = msg; this.emit("watch", msg); break;
      case T.WATCH_STATUS: this.watchStatus = msg; this.emit("watch", msg); break;
      case T.CONTACTS:
        this.contacts = (msg.contacts || []).filter(c => c && c.name && c.numbers && c.numbers.length);
        this.contacts.sort((a, b) => a.name.localeCompare(b.name));
        this.emit("contacts"); this.emit("threads"); break;
      case T.SYNC:
        for (const s of msg.threads || []) this._upsertThread(s);
        // a group can change id (virtual "g:…" → a real Android thread after the first group send): fold old copies in
        for (const s of msg.threads || []) if (isGroup(s)) {
          const k = memberKey(s.addresses);
          for (const t of [...this.threads.values()]) if (t.id !== s.id && isGroup(t) && memberKey(t.addresses) === k && !String(t.id).startsWith("new:")) this._moveThread(t.id, s.id);
        }
        this.synced = true;
        this.emit("threads"); break;
      case T.THREAD: {
        if (!this.threads.has(msg.threadId)) this._upsertThread({ id: msg.threadId, address: (msg.messages[0] || {}).address });
        this._mergeMessages(msg.threadId, msg.messages || []);
        this.loaded.add(msg.threadId);
        this.hasMore.set(msg.threadId, !!msg.hasMore);
        this._refreshSnippet(msg.threadId);
        this.emit("messages", msg.threadId); this.emit("threads"); break;
      }
      case T.INCOMING: {
        const m = msg.message; if (!m) break;
        const prevUnread = (this.threads.get((msg.thread && msg.thread.id) || m.threadId) || {}).unread || 0;
        const { unread: _u, ...threadInfo } = msg.thread || { id: m.threadId, address: m.address };
        const t = this._upsertThread(threadInfo);
        this._mergeMessages(t.id, [m]);
        this._refreshSnippet(t.id);
        if (msg.thread && typeof msg.thread.unread === "number") t.unread = this._effectiveUnread(t, msg.thread.unread, prevUnread, true);
        this.emit("incoming", { thread: t, message: m });
        this.emit("messages", t.id); this.emit("threads"); break;
      }
      case T.STATUS: this._status(msg); break;
      case T.ERROR: this.emit("error", msg); break;
    }
  }
  _status(s) {
    const local = this.pending.get(s.clientMsgId);
    if (!local) return; // a status for a send made from another client; the next sync/thread fetch will show it
    if (s.threadId && local.threadId !== s.threadId) {
      const prov = local.threadId;
      if (s.thread) this._upsertThread(s.thread);
      this._moveThread(prov, s.threadId);
    }
    if (s.msgId) {
      // drop a duplicate that may have arrived via a thread fetch
      const list = this.messages.get(local.threadId) || [];
      const dupIdx = list.findIndex(m => m !== local && m.id === s.msgId);
      if (dupIdx >= 0) list.splice(dupIdx, 1);
      local.id = s.msgId;
    }
    if (s.date) local.date = s.date;
    local.status = s.status === STATUS.FAILED ? STATUS.FAILED : better(local.status, s.status);
    local.error = s.status === STATUS.FAILED ? (s.error || { code: "unknown", message: "Not sent" }) : null;
    if (s.status === STATUS.DELIVERED || s.status === STATUS.FAILED || (local.parts && s.status === STATUS.SENT)) this.pending.delete(s.clientMsgId);
    this._refreshSnippet(local.threadId);
    const t = this.threads.get(local.threadId);
    if (t && t.lastDir === "out") t.lastStatus = local.status;
    this.emit("messages", local.threadId); this.emit("threads");
  }

  // ---------- local actions ----------
  /**
   * Adds an outgoing message locally; returns the payload to transmit. `to` is one number, or an array for a group:
   * a group text goes out as one MMS (mms.send with to:[…] and no attachments).
   */
  addOutgoing(to, body) {
    const clientMsgId = this.uid();
    const list0 = uniqueRecipients(Array.isArray(to) ? to : [to]);
    const group = list0.length >= 2;
    let t = this.threadByMembers(list0);
    if (!t) {
      const id = "new:" + (group ? "g:" + memberKey(list0) : phoneKey(list0[0]));
      t = this.threads.get(id) || (group
        ? { id, address: list0[0], isGroup: true, addresses: list0, name: null, provisional: true, unread: 0 }
        : { id, address: list0[0], name: this.nameFor(list0[0]), provisional: true, unread: 0 });
      this.threads.set(id, t);
      this.loaded.add(id);
    }
    const recips = isGroup(t) ? [...t.addresses] : [t.address];
    const m = { id: null, clientMsgId, threadId: t.id, address: recips[0], body, date: this.now(), dir: "out", status: "sending" };
    if (recips.length > 1) { m.to = recips; m.group = true; }
    const list = this.messages.get(t.id) || [];
    list.push(m); this.messages.set(t.id, list);
    this.pending.set(clientMsgId, m);
    Object.assign(t, { snippet: body, date: m.date, lastDir: "out", lastStatus: "sending", lastFrom: null });
    this.emit("messages", t.id); this.emit("threads");
    const payload = recips.length > 1
      ? { type: T.MMS_SEND, clientMsgId, to: recips, body, attachments: [] }
      : { type: T.SEND, clientMsgId, to: t.address, body };
    return { threadId: t.id, payload };
  }
  /**
   * Adds an outgoing picture message. `attachments` = [{meta, url, mime, width, height}] where meta is the transfer
   * description (xfer, size, sha256, chunks, mime, name, width, height). Returns the mms.send payload.
   */
  addOutgoingMms(to, body, attachments) {
    const r = this.addOutgoing(to, body || "");
    const m = this.pending.get(r.payload.clientMsgId);
    m.parts = attachments.map(a => ({ id: null, local: true, url: a.url, mime: a.mime, width: a.width, height: a.height, size: a.meta.size }));
    const t = this.threads.get(m.threadId);
    if (t) t.snippet = snippetOf(m);
    this.emit("messages", m.threadId); this.emit("threads");
    return { threadId: m.threadId, msg: m, payload: { type: T.MMS_SEND, clientMsgId: m.clientMsgId, to: m.to || m.address, body: body || "", attachments: attachments.map(a => a.meta) } };
  }
  failLocal(clientMsgId, message) {
    this._status({ clientMsgId, status: STATUS.FAILED, error: { code: "not_connected", message } });
  }
  removeMessage(threadId, msg) {
    const list = this.messages.get(threadId) || [];
    const i = list.indexOf(msg); if (i >= 0) list.splice(i, 1);
    if (msg.clientMsgId) this.pending.delete(msg.clientMsgId);
    this.emit("messages", threadId);
  }
  markRead(threadId) {
    const t = this.threads.get(threadId); if (!t) return false;
    const list = this.messages.get(threadId) || [];
    const newest = Math.max(t.date || 0, list.length ? list[list.length - 1].date || 0 : 0);
    if (newest && newest !== this.readMarks[threadId] && !String(threadId).startsWith("new:")) {
      this.readMarks[threadId] = newest;
      if (this.saveReadMarks) { try { this.saveReadMarks(this.readMarks); } catch { } }
    }
    if (!t.unread) return false;
    t.unread = 0;
    for (const m of this.messages.get(threadId) || []) if (m.dir === "in") m.read = true;
    this.emit("threads");
    return true;
  }
}

export function isGroup(t) { return !!(t && t.isGroup && Array.isArray(t.addresses) && t.addresses.length >= 2); }

export function snippetOf(m) {
  if (!m) return "";
  const label = partsLabel(m.parts);
  if (label && m.body) return "📷 " + m.body;
  return m.body || (label ? "📷 " + label : "");
}

function better(a, b) {
  if (a === STATUS.FAILED && !b) return a;
  if (!b) return a; if (!a) return b;
  if (b === STATUS.FAILED) return b;
  return (RANK[b] ?? -2) >= (RANK[a] ?? -2) ? b : a;
}
