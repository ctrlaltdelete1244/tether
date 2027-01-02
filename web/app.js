// Tether web client — UI. State lives in store.js, wire format in protocol.js, connections in transport.js.
import { T, STATUS, deriveKeys, importKeyB64, normalizePairCode, formatPairCode, generatePairCode, smsSegments, phoneKey, looksLikePhone,
  prepareTransfer, DEFAULT_MMS_MAX_BYTES, partsLabel, groupTitle, splitRecipients, uniqueRecipients } from "./protocol.js";
import { Store, isGroup } from "./store.js";
import { Media } from "./media.js";
import { prepareAttachment, attachmentBudget } from "./imaging.js";
import { RelayTransport, DemoTransport } from "./transport.js";
import { FakeWatch } from "./demo.js";
import { QUICK, foldReactions, summarize, myReaction, reactionText, describeReaction, parseReaction, emojiKey, isEmoji } from "./reactions.js";

const VERSION = "0.5.0";
const DEFAULT_RELAY = "https://tether-relay-wy1m.onrender.com"; // Render free web service (relay/)
const OLD_DEFAULT_RELAYS = ["https://tether-relay.onrender.com"]; // placeholder used before the relay was deployed
const LS_KEY = "tether.v1";
const $ = (id) => document.getElementById(id);

// ---------- settings ----------
const settings = Object.assign({
  relayUrl: DEFAULT_RELAY, pair: null, clientId: null, notify: false,
  enterSends: matchMedia("(pointer: fine)").matches, demo: false,
}, safeJSON(localStorage.getItem(LS_KEY)));
if (!settings.relayUrl || OLD_DEFAULT_RELAYS.includes(settings.relayUrl)) settings.relayUrl = DEFAULT_RELAY;
if (!settings.clientId) settings.clientId = "c_" + Math.random().toString(36).slice(2, 12);
saveSettings();
function saveSettings() { localStorage.setItem(LS_KEY, JSON.stringify(settings)); }
function safeJSON(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }

// ---------- runtime state ----------
const READ_KEY = "tether.readMarks";
function loadReadMarks() { try { return JSON.parse(localStorage.getItem(READ_KEY) || "{}") || {}; } catch { return {}; } }
const store = new Store({ readMarks: loadReadMarks(), saveReadMarks: (m) => {
  const keep = Object.entries(m).sort((x, y) => y[1] - x[1]).slice(0, 300);
  localStorage.setItem(READ_KEY, JSON.stringify(Object.fromEntries(keep)));
} });
let transport = null;
let conn = { state: "offline", info: {} };
let route = { view: "list" };        // {view:"list"} | {view:"thread", id} | {view:"new"}
let composeRecipient = null;          // {address, name} or {group:true, addresses, names} while composing to people with no thread yet
let composeChips = [];                // [{address, name}] picked so far on the New message screen
let lastWarning = null;
const media = new Media({ send: (p) => send(p), canSend: () => canSend() });
const liveIds = new Set();            // ids of messages that arrived while open: load their pictures full size
const mediaErr = new Map();           // media key -> error text
let tray = [];                        // pictures waiting in the composer: {id, file, status, att, url, err}
let trayGen = 0;
const MAX_ATTACH = 4;

// ---------- small DOM helper ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.setAttribute("style", v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
function icon(id, cls) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  if (cls) s.setAttribute("class", cls);
  const u = document.createElementNS("http://www.w3.org/2000/svg", "use");
  u.setAttribute("href", "#" + id); s.append(u); return s;
}

// ---------- formatting ----------
const fmtTime = (d) => new Date(d).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); }
function fmtListDate(d) {
  if (!d) return "";
  const days = Math.round((startOfDay(Date.now()) - startOfDay(d)) / 864e5);
  if (days <= 0) return fmtTime(d);
  if (days === 1) return "Yesterday";
  if (days < 7) return new Date(d).toLocaleDateString([], { weekday: "short" });
  return new Date(d).toLocaleDateString([], { month: "short", day: "numeric", year: new Date(d).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}
function fmtDay(d) {
  const days = Math.round((startOfDay(Date.now()) - startOfDay(d)) / 864e5);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return new Date(d).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: new Date(d).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}
function fmtPhone(a) {
  const d = String(a || "").replace(/\D/g, "");
  if (d.length === 11 && d[0] === "1") return `+1 (${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  return a || "";
}
function displayName(t) {
  if (!t) return "Unknown";
  if (isGroup(t)) return groupTitle(t.addresses.map((a, i) => store.nameFor(a, (t.names && t.names[i]) || null) || fmtPhone(a)));
  return store.nameFor(t.address, t.name) || fmtPhone(t.address) || "Unknown";
}
const firstName = (n) => /\p{L}/u.test(n || "") ? String(n).trim().split(/\s+/)[0] : n;
function senderLabel(m) { const f = m.from || { address: m.address }; return store.nameFor(f.address, f.name) || fmtPhone(f.address) || "Someone"; }
function memberLine(addresses, names) { return addresses.map((a, i) => store.nameFor(a, names && names[i]) || fmtPhone(a)).join(", "); }
function groupAvatar(cls = "") { const el = h("div", { class: "avatar group " + cls, style: "--c: hsl(174 45% 58%)" }); el.append(icon("i-group")); return el; }
const threadAvatar = (t, cls = "") => isGroup(t) ? groupAvatar(cls) : avatar(displayName(t), t.address, cls);
function hue(s) { let x = 0; for (const c of String(s)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x % 360; }
function avatar(name, address, cls = "") {
  const known = name && !looksLikePhone(name);
  const initials = known ? name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("").toUpperCase() : "";
  const el = h("div", { class: "avatar " + cls, style: `--c: hsl(${hue(phoneKey(address) || name)} 55% 68%)` });
  if (initials && /\p{L}|\p{N}/u.test(initials)) el.textContent = initials; else el.append(icon("i-watch"));
  return el;
}
function highlight(text, q) {
  if (!q) return text;
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return text;
  return [text.slice(0, i), h("mark", {}, text.slice(i, i + q.length)), text.slice(i + q.length)];
}
function linkify(text) {
  const out = []; const re = /\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/gi; let last = 0, m;
  while ((m = re.exec(text))) { out.push(text.slice(last, m.index), h("a", { href: m[0], target: "_blank", rel: "noopener noreferrer" }, m[0])); last = m.index + m[0].length; }
  out.push(text.slice(last)); return out;
}
function statusIcon(status, error) {
  switch (status) {
    case "sending": case STATUS.QUEUED: return [icon("i-clock"), status === "sending" ? "Sending" : "Queued on watch"];
    case STATUS.SENT: return [icon("i-check"), "Sent"];
    case STATUS.DELIVERED: return [icon("i-check2", "tick2 delivered"), "Delivered"];
    case STATUS.FAILED: return [icon("i-alert"), "Not sent · tap to retry"];
    default: return [null, ""];
  }
}

// ---------- connection ----------
async function startConnection() {
  stopConnection();
  store.reset();
  if (settings.demo) {
    const keys = await deriveKeys(generatePairCode());
    const watch = new FakeWatch();
    transport = new DemoTransport({ watch, key: keys.key });
    window.__tetherDemoWatch = watch; // handy for poking at it from devtools: __tetherDemoWatch.receive("+12185550142","hi")
  } else if (settings.pair) {
    const key = await importKeyB64(settings.pair.keyB64);
    transport = new RelayTransport({ relayUrl: settings.relayUrl || DEFAULT_RELAY, roomId: settings.pair.roomId, key, clientId: settings.clientId });
  } else return;
  transport.onstate = (state, info) => { conn = { state, info: info || {} }; if (info && info.warning) { lastWarning = info.warning; toast(info.warning); } renderConn(); };
  transport.onmessage = (m) => { if (m.type === T.MEDIA_START || m.type === T.MEDIA_ERROR) media.onMessage(m); else store.apply(m); };
  transport.onbinary = (p) => media.onBinary(p);
  transport.onwatch = (online) => {
    if (!online) { renderConn(); return; }
    send({ type: T.HELLO, clientId: settings.clientId, app: "tether-web", version: VERSION });
    send({ type: T.SYNC_REQUEST, limit: 60 });
    send({ type: T.CONTACTS_REQUEST });
    if (route.view === "thread" && !route.id.startsWith("new:")) send({ type: T.THREAD_REQUEST, threadId: route.id, limit: 60 });
    media.resume();
    renderConn();
  };
  transport.start();
  renderAll();
}
function stopConnection() { if (transport) { transport.stop(); transport = null; } }
function canSend() { return transport && (conn.state === "demo" || conn.state === "connected"); }
async function send(payload) {
  if (!transport) throw new Error("Not connected");
  return transport.send(payload);
}

function connSummary() {
  const st = conn.state;
  if (st === "demo") return { cls: "demo", text: "Demo", banner: { cls: "demo", text: "Demo mode — sample conversations on a pretend watch. Nothing is really sent. Texts to “Failure Test” show what a failed send looks like." } };
  if (st === "connected") {
    const ws = store.watchStatus, w = store.watch;
    if (w && w.perms && w.perms.send === false) return { cls: "bad", text: "Watch", banner: { cls: "bad", text: "Your watch is connected but Tether doesn't have permission to send SMS there. Open Tether on the watch and allow SMS." } };
    if (ws && ws.sending === "blocked") return { cls: "bad", text: "Watch", banner: { cls: "bad", text: "The watch can't send texts right now" + (ws.detail ? ": " + ws.detail : ".") } };
    return { cls: "ok", text: "Watch connected", banner: null };
  }
  if (st === "waking") return { cls: "busy", text: "Waking relay…", banner: { cls: "busy", text: "Waking the relay server… the free server naps when idle and takes up to a minute to start." } };
  if (st === "connecting") return { cls: "busy", text: "Connecting…", banner: null };
  if (st === "waiting") return { cls: "busy", text: "Waiting for watch", banner: { cls: "busy", text: "Connected to the relay. Waiting for your watch — make sure Tether is switched on there and the watch has a connection." } };
  const i = conn.info || {};
  if (i.fatal) return { cls: "bad", text: "Unpaired", banner: { cls: "bad", text: i.fatal } };
  const secs = i.retryAt ? Math.max(0, Math.round((i.retryAt - Date.now()) / 1000)) : null;
  return { cls: "bad", text: "Offline", banner: { cls: "bad", text: (i.reason || "Not connected") + (secs != null ? ` · retrying in ${secs}s` : "") } };
}
let connTick = null;
function renderConn() {
  const s = connSummary();
  const pill = $("connPill");
  pill.className = "pill " + s.cls; pill.querySelector(".pill-text").textContent = s.text;
  const b = $("banner");
  if (s.banner) { b.hidden = false; b.className = "banner " + s.banner.cls; b.textContent = s.banner.text; } else b.hidden = true;
  clearTimeout(connTick);
  if (conn.state === "offline" && conn.info && conn.info.retryAt) connTick = setTimeout(renderConn, 1000);
  updateSendButton();
  if (!$("settings").hidden) renderSettings();
  if (route.view === "thread") renderThreadHeader();
}

// ---------- routing ----------
function parseHash() {
  const hsh = location.hash.replace(/^#\/?/, "");
  if (hsh.startsWith("t/")) return { view: "thread", id: decodeURIComponent(hsh.slice(2)) };
  if (hsh === "new") return { view: "new" };
  return { view: "list" };
}
function go(hash, replace) {
  if (replace) history.replaceState(history.state, "", hash); else if (location.hash !== hash) history.pushState(null, "", hash);
  onRoute();
}
function onRoute() {
  const prev = route;
  route = parseHash();
  if (tray.length && !(prev.view === route.view && prev.id === route.id) && !(prev.view === "new" && route.view === "thread")) clearTray();
  if (route.view === "thread" && !store.threads.has(route.id) && store.synced) route = { view: "list" };
  if (route.view !== "new" && prev.view === "new" && !(route.view === "thread")) { composeRecipient = null; composeChips = []; }
  $("shell").classList.toggle("in-thread", route.view !== "list");
  if (route.view === "thread") openThread(route.id);
  renderList();
  renderThreadPane();
}

// ---------- list ----------
function renderList() {
  const list = $("threadList");
  const q = $("search").value.trim();
  const ql = q.toLowerCase();
  list.replaceChildren();
  let threads = store.sortedThreads();
  if (q) threads = threads.filter(t => displayName(t).toLowerCase().includes(ql) || (isGroup(t) ? t.addresses : [t.address]).some(a => String(a).includes(q) || phoneKey(a).includes(phoneKey(q) || "§") || (store.nameFor(a) || "").toLowerCase().includes(ql)) || (t.snippet || "").toLowerCase().includes(ql));
  if (!store.synced && !threads.length) {
    list.append(h("div", { class: "list-empty" }, conn.state === "demo" || conn.state === "connected" ? "Loading conversations…" : "Conversations appear here once your watch connects."));
    return;
  }
  if (q && threads.length) list.append(h("div", { class: "section-label" }, "Conversations"));
  for (const t of threads) list.append(threadItem(t, q));
  if (q) {
    const contactHits = [];
    for (const c of store.contacts) {
      if (!(c.name.toLowerCase().includes(ql) || c.numbers.some(n => phoneKey(n).includes(phoneKey(q) || "§")))) continue;
      for (const n of c.numbers) contactHits.push({ name: c.name, number: n });
    }
    if (contactHits.length) {
      list.append(h("div", { class: "section-label" }, "Contacts"));
      for (const c of contactHits.slice(0, 30)) list.append(contactItem(c, q, () => startCompose(c.number, c.name)));
    }
    if (looksLikePhone(q) && !threads.length) {
      list.append(h("div", { class: "section-label" }, "Number"));
      list.append(contactItem({ name: "Message " + fmtPhone(q), number: q }, "", () => startCompose(q, null)));
    }
    if (!threads.length && !contactHits.length && !looksLikePhone(q)) list.append(h("div", { class: "list-empty" }, `No results for “${q}”.`));
  } else if (!threads.length) {
    list.append(h("div", { class: "list-empty" }, "No conversations yet. Tap New to send a text from your watch's number."));
  }
}
function threadItem(t, q) {
  const name = displayName(t);
  const active = route.view === "thread" && route.id === t.id;
  const snippet = [];
  if (t.lastDir === "out") {
    if (t.lastStatus === STATUS.FAILED) snippet.push(h("span", { class: "fail" }, "Not sent · "));
    else snippet.push("You: ");
  } else if (isGroup(t) && t.lastFrom) snippet.push(firstName(store.nameFor(t.lastFrom.address, t.lastFrom.name) || fmtPhone(t.lastFrom.address)) + ": ");
  snippet.push(...[].concat(highlight(describeReaction(t.snippet) || t.snippet || "", q)));
  return h("button", { class: `thread-item${active ? " active" : ""}${t.unread ? " unread" : ""}`, role: "listitem", onclick: () => { $("search").value = ""; go("#/t/" + encodeURIComponent(t.id)); } },
    threadAvatar(t),
    h("div", { class: "meta" },
      h("div", { class: "top" }, h("span", { class: "name" }, highlight(name, q)), h("span", { class: "time" }, fmtListDate(t.date))),
      h("div", { class: "snippet" }, h("span", { style: "overflow:hidden;text-overflow:ellipsis" }, snippet))),
    t.unread ? h("span", { class: "badge" }, String(t.unread)) : null);
}
function contactItem(c, q, onclick) {
  return h("button", { class: "thread-item", onclick },
    avatar(c.name, c.number),
    h("div", { class: "meta" }, h("div", { class: "top" }, h("span", { class: "name" }, highlight(c.name, q))), h("div", { class: "snippet" }, fmtPhone(c.number))));
}

// ---------- thread pane ----------
function openThread(id) {
  if (id.startsWith("new:")) return;
  if (!store.loaded.has(id) && canSend()) send({ type: T.THREAD_REQUEST, threadId: id, limit: 60 }).catch(() => {});
  if (store.markRead(id) && canSend()) send({ type: T.MARK_READ, threadId: id }).catch(() => {});
}
function currentThreadId() { return route.view === "thread" ? route.id : null; }
function renderThreadPane() {
  const inThread = route.view === "thread" || route.view === "new";
  $("emptyState").hidden = inThread;
  $("threadView").hidden = !inThread;
  if (!inThread) return;
  const composing = route.view === "new" && !composeRecipient;
  $("composeTo").hidden = !composing;
  renderThreadHeader();
  renderMessages(true);
  updateSendButton();
  if (composing) { renderSuggest(); setTimeout(() => $("toInput").focus(), 30); }
  else if (matchMedia("(pointer: fine)").matches) setTimeout(() => $("msgInput").focus(), 30);
}
function renderThreadHeader() {
  const av = $("threadAvatar"), nm = $("threadName"), sub = $("threadSub");
  if (route.view === "new") {
    if (composeRecipient && composeRecipient.group) {
      av.replaceWith(Object.assign(groupAvatar("sm"), { id: "threadAvatar" }));
      nm.textContent = groupTitle(composeRecipient.addresses.map((a, i) => composeRecipient.names[i] || fmtPhone(a)));
      sub.textContent = "New group · " + composeRecipient.addresses.length + " people";
    } else if (composeRecipient) {
      const name = composeRecipient.name || fmtPhone(composeRecipient.address);
      av.replaceWith(Object.assign(avatar(name, composeRecipient.address, "sm"), { id: "threadAvatar" }));
      nm.textContent = name; sub.textContent = composeRecipient.name ? fmtPhone(composeRecipient.address) : "New conversation";
    } else {
      av.replaceWith(Object.assign(h("div", { class: "avatar sm", style: "--c:#334155" }, icon("i-new")), { id: "threadAvatar" }));
      nm.textContent = "New message"; sub.textContent = "Sent from your watch's number";
    }
    return;
  }
  const t = store.threads.get(route.id);
  if (!t) return;
  const name = displayName(t);
  av.replaceWith(Object.assign(threadAvatar(t, "sm"), { id: "threadAvatar" }));
  nm.textContent = name;
  if (isGroup(t)) { sub.textContent = memberLine(t.addresses, t.names); sub.title = sub.textContent; return; }
  sub.removeAttribute("title");
  sub.textContent = store.nameFor(t.address, t.name) ? fmtPhone(t.address) : (canSend() ? "via your watch" : connSummary().text);
}
function renderMessages(forceBottom) {
  const box = $("messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren();
  if (route.view === "new") {
    box.append(h("div", { class: "thread-loading" }, composeRecipient ? (composeRecipient.group ? "Your message goes to everyone as one group text (MMS) from the watch's number. Group texts need the watch's mobile data." : "Your text goes out from the watch's own number.")
      : composeChips.length ? "Add more people for a group, or press Next." : "Choose a contact or type a number."));
    return;
  }
  const id = route.id;
  const all = store.messages.get(id) || [];
  const fold = foldReactions(all);                  // reaction texts → badges (reactions.js)
  const list = all.filter(m => !fold.hidden.has(m));
  if (!store.loaded.has(id) && !list.length) { box.append(h("div", { class: "thread-loading" }, canSend() ? "Loading messages…" : "Messages load when your watch is connected.")); return; }
  if (store.hasMore.get(id)) box.append(h("button", { class: "load-more", onclick: () => loadEarlier(id) }, "Load earlier messages"));
  let lastDay = null;
  const groupThread = isGroup(store.threads.get(id));
  list.forEach((m, i) => {
    const day = startOfDay(m.date);
    let newDay = false;
    if (day !== lastDay) { box.append(h("div", { class: "day" }, fmtDay(m.date))); lastDay = day; newDay = true; }
    if (groupThread && m.dir === "in") {
      const prev = list[i - 1];
      const sameSender = prev && prev.dir === "in" && !newDay && phoneKey((prev.from || prev).address) === phoneKey((m.from || m).address);
      if (!sameSender) box.append(h("div", { class: "msg in sender-row" }, h("div", { class: "sender" }, senderLabel(m))));
    }
    const next = list[i + 1];
    const grouped = next && next.dir === m.dir && next.dir === "in" && next.date - m.date < 120000 && startOfDay(next.date) === day
      && (!groupThread || phoneKey((next.from || next).address) === phoneKey((m.from || m).address));
    const groupedOut = next && m.dir === "out" && next.dir === "out" && next.date - m.date < 120000 && m.status === STATUS.DELIVERED && next.status === STATUS.DELIVERED;
    const [ic, label] = m.dir === "out" ? statusIcon(m.status, m.error) : [null, ""];
    const info = h("div", { class: "info", title: m.error && m.error.code ? "Error: " + m.error.code : null }, fmtTime(m.date), ic ? " · " : null, ic, m.dir === "out" ? label : null);
    const err = m.status === STATUS.FAILED && m.error && m.error.message ? h("div", { class: "err" }, m.error.message) : null;
    const failedReaction = m.dir === "out" && parseReaction(m.body) ? describeReaction(m.body) : null;
    const bubble = m.parts && m.parts.length
      ? h("div", { class: "bubble has-media" }, m.parts.map(p => mediaEl(m, p)), m.body ? h("div", { class: "cap" }, linkify(m.body)) : null)
      : h("div", { class: "bubble" }, failedReaction || linkify(m.body || ""));
    const rs = fold.reactions.get(m);
    const reactable = !!m.id || m.status === STATUS.SENT || m.status === STATUS.DELIVERED;
    if (reactable) attachReactGestures(bubble, id, m);
    const row = h("div", { class: "bubble-row" }, bubble,
      reactable ? h("button", { class: "react-btn", type: "button", title: "React", "aria-label": "React", onclick: (e) => { e.stopPropagation(); openPicker(id, m, bubble); } }, "☺") : null);
    const el = h("div", { class: `msg ${m.dir} ${m.status || ""}${grouped || groupedOut ? " grouped" : ""}${rs ? " has-reactions" : ""}` }, row,
      rs ? reactionBadge(id, m, rs) : null, info, err);
    if (m.status === STATUS.FAILED) el.addEventListener("click", (e) => { if (!e.target.closest(".media, .reactions, .react-btn")) retry(id, m); });
    box.append(el);
  });
  if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;
}
// ---------- pictures in messages ----------
const isGif = (p) => /gif/i.test((p && p.mime) || "");
function wantVariant(m, p) { return isGif(p) || liveIds.has(m.id) || (p.size && p.size <= 100 * 1024) ? "full" : "thumb"; }
function mediaEl(m, p) {
  const style = p.width && p.height ? `aspect-ratio:${p.width} / ${p.height}` : null;
  const el = h("button", { class: "media" + (isGif(p) ? " gif" : ""), type: "button", style, title: isGif(p) ? "GIF · tap to open" : "Tap to view full size" });
  el.addEventListener("click", (e) => { e.stopPropagation(); openViewer(p); });
  let url = null, showingFull = false;
  if (p.local) { url = p.url; showingFull = true; }
  else if (p.id) {
    const v = wantVariant(m, p);
    const full = media.cached(p.id, "full"), have = full || media.cached(p.id, v);
    if (have) { url = have.url; showingFull = !!full; }
    else {
      const key = Media.key(p.id, v);
      if (mediaErr.has(key)) {
        el.classList.add("failed"); el.textContent = "Picture didn't load · tap to retry";
        el.onclick = (e) => { e.stopPropagation(); mediaErr.delete(key); renderMessages(false); };
        return el;
      }
      el.classList.add("loading");
      if (canSend()) media.get(p.id, v).catch(() => {});
    }
  } else el.classList.add("loading");
  if (url) el.append(h("img", { src: url, alt: isGif(p) ? "GIF" : "Picture", draggable: "false" }));
  if (isGif(p) && !showingFull) el.append(h("span", { class: "tag" }, "GIF"));
  if (m.progress != null && m.progress < 1 && m.status === "sending") el.append(h("span", { class: "prog", style: `width:${Math.round(m.progress * 100)}%` }));
  return el;
}
let mediaRender = 0;
media.on((key, entry, err) => {
  if (err) mediaErr.set(key, err); else mediaErr.delete(key);
  if (!mediaRender) mediaRender = requestAnimationFrame(() => { mediaRender = 0; if (route.view === "thread") renderMessages(false); refreshViewer(); });
});

// ---------- full-size viewer ----------
let viewerPart = null;
function openViewer(p) {
  viewerPart = p;
  $("viewer").hidden = false;
  if (!p.local && p.id && !media.cached(p.id, "full")) media.get(p.id, "full").catch(() => {});
  refreshViewer();
}
function closeViewer() { $("viewer").hidden = true; viewerPart = null; $("viewerImg").removeAttribute("src"); }
function refreshViewer() {
  const p = viewerPart; if (!p) return;
  const full = p.local ? { url: p.url, size: p.size } : media.cached(p.id, "full");
  const shown = full || (p.id && media.cached(p.id, "thumb"));
  const img = $("viewerImg"), msg = $("viewerMsg");
  if (shown) { if (img.getAttribute("src") !== shown.url) img.src = shown.url; img.hidden = false; } else img.hidden = true;
  const err = p.id && mediaErr.get(Media.key(p.id, "full"));
  msg.hidden = !!full; msg.textContent = err ? "Couldn't load the full picture: " + err : "Loading full size from the watch…";
  const sz = full && full.size ? ` · ${Math.round(full.size / 1024)} KB` : "";
  $("viewerInfo").textContent = (isGif(p) ? "GIF" : "Picture") + (p.width && p.height ? ` · ${p.width}×${p.height}` : "") + sz;
  const save = $("viewerSave");
  if (full) { save.hidden = false; save.href = full.url; save.download = "tether-" + (p.id || Date.now()) + (isGif(p) ? ".gif" : ".jpg"); } else save.hidden = true;
}

// ---------- reactions (client-side only: they travel as ordinary texts, see reactions.js) ----------
let popEl = null, popFor = null;
function closePop() { if (popEl) { popEl.remove(); popEl = null; popFor = null; } }
function placePop(el, anchor) {
  document.body.append(el);
  const r = anchor.getBoundingClientRect(), pw = el.offsetWidth, ph = el.offsetHeight, vw = innerWidth, vh = innerHeight;
  let top = r.top - ph - 8; if (top < 8) top = Math.min(vh - ph - 8, r.bottom + 8);
  let left = r.left + r.width / 2 - pw / 2; left = Math.max(8, Math.min(vw - pw - 8, left));
  el.style.top = Math.max(8, top) + "px"; el.style.left = left + "px";
}
function reactorName(w) { return w.self ? "You" : (store.nameFor(w.address, w.name) || fmtPhone(w.address) || "Someone"); }
function openPicker(threadId, m, anchor) {
  closePop();
  const all = store.messages.get(threadId) || [];
  const mine = myReaction(foldReactions(all).reactions.get(m));
  const pick = (emoji) => { closePop(); const same = mine && emojiKey(mine.emoji) === emojiKey(emoji); sendReaction(threadId, m, same ? mine.emoji : emoji, same); };
  const custom = h("input", { class: "react-custom", type: "text", placeholder: "Any emoji", "aria-label": "Any emoji", maxlength: "16", hidden: true, enterkeyhint: "send" });
  custom.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return; e.preventDefault();
    const v = custom.value.trim();
    if (!isEmoji(v)) { toast("Type or paste one emoji."); return; }
    pick(v);
  });
  const el = h("div", { class: "react-pop picker", role: "menu", "aria-label": "React to this message" },
    h("div", { class: "react-row" },
      QUICK.map(e => h("button", { type: "button", class: "react-choice" + (mine && emojiKey(mine.emoji) === emojiKey(e) ? " mine" : ""), title: mine && emojiKey(mine.emoji) === emojiKey(e) ? "Remove your reaction" : "React " + e, onclick: () => pick(e) }, e)),
      mine && !QUICK.some(e => emojiKey(e) === emojiKey(mine.emoji)) ? h("button", { type: "button", class: "react-choice mine", title: "Remove your reaction", onclick: () => pick(mine.emoji) }, mine.emoji) : null,
      h("button", { type: "button", class: "react-choice more", title: "Any emoji", "aria-label": "Any emoji", onclick: () => { custom.hidden = false; custom.focus(); } }, "+")),
    custom,
    m.body && !parseReaction(m.body) ? h("button", { type: "button", class: "react-copy", onclick: () => { closePop(); navigator.clipboard && navigator.clipboard.writeText(m.body).then(() => toast("Copied"), () => toast("Couldn't copy")); } }, "Copy text") : null);
  el.addEventListener("click", (e) => e.stopPropagation());
  popEl = el; popFor = m;
  placePop(el, anchor);
}
function reactionBadge(threadId, m, rs) {
  const groups = summarize(rs);
  const label = groups.map(g => `${g.emoji} ${g.who.map(reactorName).join(", ")}`).join("\n");
  return h("button", { class: "reactions", type: "button", title: label, "aria-label": "Reactions: " + label.replace(/\n/g, "; "),
    onclick: (e) => { e.stopPropagation(); openReactionInfo(threadId, m, rs, e.currentTarget); } },
    groups.map(g => h("span", { class: "r" + (g.mine ? " mine" : "") + (g.pending ? " pending" : "") }, g.emoji, g.count > 1 ? h("b", {}, String(g.count)) : null)));
}
function openReactionInfo(threadId, m, rs, anchor) {
  closePop();
  const rows = summarize(rs).map(g => {
    const names = g.who.map(reactorName);
    return g.mine
      ? h("button", { type: "button", class: "react-who mine", title: "Remove your reaction", onclick: () => { closePop(); sendReaction(threadId, m, g.emoji, true); } },
          h("span", { class: "e" }, g.emoji), h("span", {}, names.join(", ")), h("span", { class: "hint" }, g.pending ? "sending…" : "tap to remove"))
      : h("div", { class: "react-who" }, h("span", { class: "e" }, g.emoji), h("span", {}, names.join(", ")));
  });
  const el = h("div", { class: "react-pop info" }, rows,
    h("button", { type: "button", class: "react-copy", onclick: () => openPicker(threadId, m, anchor) }, myReaction(rs) ? "Change my reaction" : "Add a reaction"));
  el.addEventListener("click", (e) => e.stopPropagation());
  popEl = el; popFor = m;
  placePop(el, anchor);
}
/** Send a reaction (or its removal) as a text through the normal send path: sms.send, or the group's mms.send. */
async function sendReaction(threadId, target, emoji, remove) {
  const t = store.threads.get(threadId);
  if (!t) return;
  const to = isGroup(t) ? [...t.addresses] : t.address;
  const gb = groupBlocker(to); if (gb) { toast(gb); return; }
  if (!canSend()) { toast("Not connected to your watch — the reaction wasn't sent."); return; }
  const { payload } = store.addOutgoing(to, reactionText(emoji, target, remove));
  try { await send(payload); } catch (e) { store.failLocal(payload.clientMsgId, "Couldn't reach the watch: " + e.message); }
}
/** Long-press (touch) and right-click open the picker. */
function attachReactGestures(bubble, threadId, m) {
  let timer = null, sx = 0, sy = 0, fired = false;
  const cancel = () => { clearTimeout(timer); timer = null; };
  bubble.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return;
    fired = false; sx = e.clientX; sy = e.clientY; cancel();
    timer = setTimeout(() => { fired = true; timer = null; if (navigator.vibrate) try { navigator.vibrate(15); } catch { } openPicker(threadId, m, bubble); }, 450);
  });
  bubble.addEventListener("pointermove", (e) => { if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); });
  for (const ev of ["pointerup", "pointercancel", "pointerleave"]) bubble.addEventListener(ev, cancel);
  bubble.addEventListener("contextmenu", (e) => { e.preventDefault(); cancel(); if (popFor !== m) openPicker(threadId, m, bubble); });
  bubble.addEventListener("click", (e) => { if (fired) { e.stopPropagation(); e.preventDefault(); fired = false; } }, true);
}
document.addEventListener("click", (e) => { if (popEl && !popEl.contains(e.target)) closePop(); });
document.addEventListener("pointerdown", (e) => { if (popEl && !popEl.contains(e.target) && !e.target.closest(".react-btn, .reactions")) closePop(); }, true);
$("messages").addEventListener("scroll", () => { if (popEl && !popEl.contains(document.activeElement)) closePop(); }, { passive: true });

function loadEarlier(id) {
  const list = store.messages.get(id) || [];
  const before = list.length ? list[0].date : Date.now();
  const box = $("messages"); const prevH = box.scrollHeight;
  const off = store.on((k, tid) => { if (k === "messages" && tid === id) { off(); requestAnimationFrame(() => { box.scrollTop = box.scrollHeight - prevH; }); } });
  send({ type: T.THREAD_REQUEST, threadId: id, before, limit: 60 }).catch(e => { off(); toast(e.message); });
}

// ---------- compose ----------
function startCompose(address, name) {
  $("search").value = ""; composeChips = [];
  const existing = store.threadByAddress(address);
  if (existing) { go("#/t/" + encodeURIComponent(existing.id)); return; }
  composeRecipient = { address, name: name || store.nameFor(address) };
  if (route.view === "new") { renderThreadPane(); renderList(); } else go("#/new");
}
function renderSuggest() {
  const q = $("toInput").value.trim(); const ql = q.toLowerCase();
  const box = $("toSuggest"); box.replaceChildren();
  renderChips();
  const typed = splitRecipients(q);
  const hits = [];
  const picked = new Set(composeChips.map(c => phoneKey(c.address)));
  const last = typed.length > 1 ? typed[typed.length - 1] : q; const lastL = last.toLowerCase();
  for (const c of store.contacts) {
    if (last && !(c.name.toLowerCase().includes(lastL) || c.numbers.some(n => phoneKey(n).includes(phoneKey(last) || "§")))) continue;
    for (const n of c.numbers) if (!picked.has(phoneKey(n))) hits.push({ name: c.name, number: n });
  }
  if (typed.length > 1 && typed.every(looksLikePhone)) box.append(contactItem({ name: `Add ${typed.length} numbers`, number: typed.join(", ") }, "", () => addTyped(q)));
  else if (looksLikePhone(q)) box.append(contactItem({ name: (composeChips.length ? "Add " : "Send to ") + fmtPhone(q), number: q }, "", () => pickRecipient(q, null)));
  for (const c of hits.slice(0, 40)) box.append(contactItem(c, last, () => pickRecipient(c.number, c.name)));
  if (!hits.length && !looksLikePhone(q) && !(typed.length > 1)) box.append(h("div", { class: "list-empty" }, store.contacts.length ? "No matching contacts. Type a phone number to text it." : "Type a phone number. Contacts appear once your watch connects."));
}
function renderChips() {
  $("toChips").replaceChildren(...composeChips.map((c, i) => h("span", { class: "chip" }, h("b", {}, c.name || fmtPhone(c.address)),
    h("button", { type: "button", "aria-label": "Remove", onclick: (e) => { e.preventDefault(); composeChips.splice(i, 1); renderSuggest(); renderMessages(true); updateDone(); } }, icon("i-x")))));
  updateDone();
}
function updateDone() {
  const b = $("toDone"); b.hidden = !composeChips.length;
  b.textContent = composeChips.length > 1 ? `Next · group of ${composeChips.length}` : "Next";
  $("toInput").placeholder = composeChips.length ? "Add another person" : "Name or number";
}
/** Add a contact/number to the recipients on the New message screen. */
function pickRecipient(address, name) {
  $("toInput").value = "";
  if (!composeChips.some(c => phoneKey(c.address) === phoneKey(address))) composeChips.push({ address, name: name || store.nameFor(address) });
  renderSuggest(); renderMessages(true); updateSendButton();
  $("toInput").focus();
}
function addTyped(text) {
  for (const n of splitRecipients(text)) if (looksLikePhone(n)) pickRecipient(n, null);
  $("toInput").value = ""; renderSuggest();
}
/** Turn the picked chips (plus anything still typed) into the conversation: an existing thread or a new one. */
function confirmRecipients() {
  const typed = splitRecipients($("toInput").value).filter(looksLikePhone);
  for (const n of typed) if (!composeChips.some(c => phoneKey(c.address) === phoneKey(n))) composeChips.push({ address: n, name: store.nameFor(n) });
  $("toInput").value = "";
  const list = uniqueRecipients(composeChips.map(c => c.address));
  if (!list.length) return false;
  const existing = store.threadByMembers(list);
  const chips = composeChips; composeChips = [];
  if (existing) { go("#/t/" + encodeURIComponent(existing.id), true); return true; }
  composeRecipient = list.length === 1 ? { address: list[0], name: chips[0].name || store.nameFor(list[0]) }
    : { group: true, addresses: list, names: list.map(a => (chips.find(c => phoneKey(c.address) === phoneKey(a)) || {}).name || store.nameFor(a) || null) };
  renderThreadPane();
  return true;
}
/** Who the composer sends to: one number, or an array for a group. */
function composeTarget() {
  if (route.view === "thread") { const t = store.threads.get(route.id); if (!t) return null; return isGroup(t) ? [...t.addresses] : t.address; }
  if (route.view === "new" && composeRecipient) return composeRecipient.group ? [...composeRecipient.addresses] : composeRecipient.address;
  return null;
}
function groupBlocker(to) {
  if (!Array.isArray(to)) return null;
  const w = store.watch;
  if (conn.state === "demo" || (w && Array.isArray(w.features) && w.features.includes("group"))) return null;
  return "Group texts need the new watch app (Tether 1.2.0 or newer). Nothing was sent.";
}

// ---------- attachments (composer tray) ----------
function mmsCaps() {
  const w = store.watch;
  const supported = conn.state === "demo" || !!(w && Array.isArray(w.features) && w.features.includes("mms"));
  const mm = (w && w.mms) || {};
  return { supported, known: !!w, maxBytes: mm.maxBytes > 0 ? mm.maxBytes : DEFAULT_MMS_MAX_BYTES, maxW: mm.maxWidth || 1600, maxH: mm.maxHeight || 1600 };
}
function addFiles(list) {
  const files = [...(list || [])].filter(f => f && (f.type ? f.type.startsWith("image/") : true));
  if (!files.length) { if (list && list.length) toast("Only pictures and GIFs can be sent."); return; }
  if (route.view === "new" && !composeRecipient && composeChips.length) confirmRecipients();
  const hasTarget = route.view === "thread" || (route.view === "new" && composeRecipient);
  if (!hasTarget) { toast("Pick who to send it to first."); return; }
  const caps = mmsCaps();
  if (caps.known && !caps.supported) toast("Your watch's Tether app is too old to send pictures. Update it (version 1.1.0 or newer).");
  const room = MAX_ATTACH - tray.length;
  if (files.length > room) toast(`Up to ${MAX_ATTACH} pictures per message.`);
  for (const file of files.slice(0, Math.max(0, room))) tray.push({ id: Math.random().toString(36).slice(2), file, status: "working", att: null, url: null, err: null });
  processTray();
}
async function processTray() {
  const gen = ++trayGen;
  renderTray(); updateSendButton();
  const caps = mmsCaps();
  const budget = attachmentBudget(caps.maxBytes, tray.length, $("msgInput").value);
  for (const it of [...tray]) {
    if (gen !== trayGen) return;
    if (it.status === "error") continue;
    if (it.status === "ready" && it.att.bytes.length <= budget) continue;
    it.status = "working"; renderTray(); updateSendButton();
    try {
      const att = await prepareAttachment(it.file, budget, { maxW: caps.maxW, maxH: caps.maxH });
      if (!tray.includes(it)) continue;
      if (gen !== trayGen) return;
      if (it.url) URL.revokeObjectURL(it.url);
      it.att = att; it.url = URL.createObjectURL(new Blob([att.bytes], { type: att.mime })); it.status = "ready";
      if (att.note) toast(att.note);
    } catch (e) { it.status = "error"; it.err = e.message || String(e); }
    renderTray(); updateSendButton();
  }
}
function removeTrayItem(it) {
  tray = tray.filter(x => x !== it);
  if (it.url) URL.revokeObjectURL(it.url);
  trayGen++; processTray();
}
function clearTray(keepUrls) {
  if (!keepUrls) for (const it of tray) if (it.url) URL.revokeObjectURL(it.url);
  tray = []; trayGen++; renderTray(); updateSendButton();
}
function renderTray() {
  const box = $("attachTray");
  box.hidden = !tray.length;
  box.replaceChildren(...tray.map(it => {
    const label = it.status === "working" ? "Shrinking to fit…" : it.status === "error" ? it.err
      : `${it.att.animated ? "GIF · " : ""}${Math.max(1, Math.round(it.att.bytes.length / 1024))} KB${it.att.note ? " · " + it.att.note.replace(/^Shrunk to fit: /, "") : ""}`;
    return h("div", { class: "tray-item " + it.status, title: it.file.name || "" },
      h("div", { class: "thumb" }, it.url ? h("img", { src: it.url, alt: "" }) : it.status === "working" ? h("div", { class: "spinner" }) : icon("i-image")),
      it.att && it.att.animated ? h("span", { class: "tag" }, "GIF") : null,
      h("div", { class: "lbl" }, label),
      h("button", { class: "rm", type: "button", "aria-label": "Remove", onclick: () => removeTrayItem(it) }, icon("i-x")));
  }));
}

function updateSendButton() {
  const text = $("msgInput").value;
  const hasTarget = route.view === "thread" || (route.view === "new" && (composeRecipient || composeChips.length));
  const ready = tray.filter(i => i.status === "ready").length, working = tray.some(i => i.status === "working");
  $("sendBtn").disabled = !(text.trim() || ready) || working || !hasTarget;
  const seg = smsSegments(text);
  const info = $("segInfo");
  if (tray.length) {
    const total = tray.reduce((n, i) => n + (i.att ? i.att.bytes.length : 0), 0);
    info.textContent = working ? "Preparing picture…" : `Picture message · ${Math.round(total / 1024)} of ${Math.round(mmsCaps().maxBytes / 1024)} KB`;
  } else if (seg.units > 100 || seg.segments > 1) {
    const cap = seg.segments <= 1 ? seg.perSegment : seg.segments * seg.perSegment;
    info.textContent = `${seg.segments} SMS · ${cap - seg.units} left${seg.encoding === "UCS-2" ? " · emoji/unicode" : ""}`;
  } else info.textContent = "";
}
function autosize() { const ta = $("msgInput"); ta.style.height = "auto"; ta.style.height = Math.min(160, ta.scrollHeight) + "px"; }

async function doSend() {
  const body = $("msgInput").value.trim();
  if (route.view === "new" && !composeRecipient && composeChips.length) { if (!confirmRecipients()) return; if (route.view !== "new" && route.view !== "thread") return; }
  if (tray.length) return doSendMms(body);
  if (!body) return;
  const to = composeTarget();
  if (to == null) return;
  const gb = groupBlocker(to); if (gb) { toast(gb); return; }
  if (!canSend()) { toast(conn.state === "waiting" ? "Your watch isn't connected yet — the text wasn't sent." : "Not connected to your watch — the text wasn't sent."); return; }
  $("msgInput").value = ""; autosize(); updateSendButton();
  const { threadId, payload } = store.addOutgoing(to, body);
  if (route.view === "new") { composeRecipient = null; go("#/t/" + encodeURIComponent(threadId), true); }
  try { await send(payload); } catch (e) { store.failLocal(payload.clientMsgId, "Couldn't reach the watch: " + e.message); }
}
function mmsBlocker() {
  const caps = mmsCaps();
  if (!caps.supported) return "Your watch's Tether app can't send pictures yet. Install the new watch app (1.1.0 or newer).";
  if (transport && transport.binOk === false) return "The relay server needs an update before it can carry pictures.";
  return null;
}
async function doSendMms(body) {
  if (tray.some(i => i.status === "working")) return;
  const to = composeTarget();
  if (to == null) return;
  if (!canSend()) { toast("Not connected to your watch — nothing was sent."); return; }
  const block = groupBlocker(to) || mmsBlocker(); if (block) { toast(block); return; }
  const ready = tray.filter(i => i.status === "ready");
  if (!ready.length) { toast("Those pictures couldn't be prepared. Remove them and try again."); return; }
  const atts = ready.map(i => ({ ...i.att, url: i.url }));
  clearTray(true);
  $("msgInput").value = ""; autosize(); updateSendButton();
  await sendMms(to, body, atts);
}
async function sendMms(to, body, atts) {
  const prepared = [];
  for (const a of atts) {
    const { meta, chunks } = await prepareTransfer(a.bytes, { mime: a.mime, name: a.name, width: a.width, height: a.height });
    prepared.push({ meta, chunks, url: a.url || URL.createObjectURL(new Blob([a.bytes], { type: a.mime })), mime: a.mime, width: a.width, height: a.height });
  }
  const { threadId, msg, payload } = store.addOutgoingMms(to, body, prepared);
  msg._retry = { to, body, atts };
  if (route.view === "new") { composeRecipient = null; go("#/t/" + encodeURIComponent(threadId), true); }
  try {
    await send(payload);
    const total = prepared.reduce((n, p) => n + p.chunks.length, 0); let done = 0;
    msg.progress = 0;
    for (const p of prepared) for (const c of p.chunks) {
      await transport.sendBinary(c);
      msg.progress = ++done / total;
      if (currentThreadId() === msg.threadId) renderMessages(false);
    }
  } catch (e) { store.failLocal(payload.clientMsgId, "Couldn't send the picture to the watch: " + e.message); }
}
async function retry(threadId, m) {
  if (!canSend()) { toast("Not connected to your watch."); return; }
  if (m._retry) {
    const block = mmsBlocker(); if (block) { toast(block); return; }
    store.removeMessage(threadId, m);
    return sendMms(m._retry.to, m._retry.body, m._retry.atts);
  }
  store.removeMessage(threadId, m);
  const { payload } = store.addOutgoing(m.to || m.address, m.body);
  try { await send(payload); } catch (e) { store.failLocal(payload.clientMsgId, "Couldn't reach the watch: " + e.message); }
}

// ---------- notifications ----------
async function notifyIncoming(thread, message) {
  const viewing = !document.hidden && currentThreadId() === thread.id;
  if (viewing) {
    if (store.markRead(thread.id) && canSend()) send({ type: T.MARK_READ, threadId: thread.id }).catch(() => {});
    return;
  }
  const name = displayName(thread);
  let text = describeReaction(message.body) || message.body || ("📷 " + (partsLabel(message.parts) || "Picture"));
  if (isGroup(thread) && message.dir === "in") text = firstName(senderLabel(message)) + ": " + text;
  if (!document.hidden) { toast(h("span", {}, h("b", {}, name), " ", text.length > 80 ? text.slice(0, 80) + "…" : text), () => go("#/t/" + encodeURIComponent(thread.id))); return; }
  if (!settings.notify || !("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
    const opts = { body: text, tag: "t-" + thread.id, renotify: true, icon: "icon-192.png", badge: "icon-192.png", data: { threadId: thread.id } };
    if (reg) await reg.showNotification(name, opts);
    else { const n = new Notification(name, opts); n.onclick = () => { focus(); go("#/t/" + encodeURIComponent(thread.id)); }; }
  } catch {}
}

// ---------- settings sheet ----------
function openSettings() { $("settings").hidden = false; $("sheetBackdrop").hidden = false; renderSettings(); }
function closeSettings() { $("settings").hidden = true; $("sheetBackdrop").hidden = true; }
function renderSettings() {
  const w = store.watch, ws = store.watchStatus, s = connSummary();
  const kv = (k, v, cls) => h("div", { class: "kv" }, h("span", {}, k), h("span", { class: cls }, v));
  const card = $("connCard"); card.replaceChildren(...[
    kv("Mode", settings.demo ? "Demo" : settings.pair ? "Paired" : "Not paired"),
    kv("Connection", s.text, s.cls === "ok" || s.cls === "demo" ? "ok" : s.cls === "bad" ? "bad" : null),
    !settings.demo && settings.pair ? kv("Pairing code", "••••-••••-" + settings.pair.code.slice(-4)) : null,
    w ? kv("Watch", w.device || "Watch") : null,
    w && w.number ? kv("Number", fmtPhone(w.number)) : null,
    w && w.perms ? kv("SMS permissions", ["send", "read", "receive", "contacts"].map(p => (w.perms[p] ? "✓ " : "✗ ") + p).join("  "), Object.values(w.perms).every(Boolean) ? "ok" : "bad") : null,
    w ? kv("Picture messages", mmsCaps().supported ? `up to ${Math.round(mmsCaps().maxBytes / 1024)} KB${w.mms && w.mms.source === "default" ? " (carrier limit unknown)" : ""}` : "update the watch app", mmsCaps().supported ? "ok" : "bad") : null,
    ws && ws.battery != null ? kv("Watch battery", ws.battery + "%" + (ws.network ? " · " + ws.network : "")) : null,
    lastWarning ? kv("Last warning", lastWarning, "bad") : null,
  ].filter(Boolean));
  $("notifyToggle").checked = settings.notify && ("Notification" in window) && Notification.permission === "granted";
  $("enterToggle").checked = settings.enterSends;
  $("relayInput").value = settings.relayUrl || "";
  $("toggleDemo").textContent = settings.demo ? (settings.pair ? "Exit demo (back to my watch)" : "Exit demo") : "Open the demo";
  $("unpairBtn").hidden = !settings.pair;
  $("ver").textContent = VERSION;
}

// ---------- toast ----------
let toastTimer = null;
function toast(content, onclick) {
  const el = $("toast");
  el.replaceChildren(content.nodeType ? content : document.createTextNode(String(content)));
  el.hidden = false;
  el.onclick = () => { el.hidden = true; onclick && onclick(); };
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 4500);
}

// ---------- top-level render ----------
function renderAll() {
  const paired = settings.demo || settings.pair;
  $("onboard").hidden = !!paired;
  $("shell").hidden = !paired;
  if (!paired) return;
  renderConn(); renderList(); renderThreadPane();
}

// ---------- events ----------
store.on((kind, data) => {
  if (kind === "threads" || kind === "contacts") {
    renderList();
    if (route.view === "thread") renderThreadHeader();
    if (route.view === "new" && !composeRecipient) renderSuggest();
    document.title = store.totalUnread() ? `(${store.totalUnread()}) Tether` : "Tether";
    if (route.view === "thread" && store.synced && !store.threads.has(route.id)) go("#/", true);
  } else if (kind === "messages") { if (data === currentThreadId()) renderMessages(false); }
  else if (kind === "rekey") { if (currentThreadId() === data.from) go("#/t/" + encodeURIComponent(data.to), true); }
  else if (kind === "incoming") { if (data.message.parts && data.message.parts.length) liveIds.add(data.message.id); notifyIncoming(data.thread, data.message); }
  else if (kind === "watch") { renderConn(); }
  else if (kind === "error") toast("Watch: " + (data.message || data.code));
});

$("pairForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = normalizePairCode($("pairCode").value);
  const err = $("pairError");
  if (!code) { err.hidden = false; err.textContent = "That code should be 12 letters and numbers, like 7K2M-9QXA-4TPD."; return; }
  err.hidden = true;
  const btn = $("pairBtn"); btn.disabled = true; btn.textContent = "Pairing…";
  try {
    const keys = await deriveKeys(code);
    const relay = $("pairRelay").value.trim();
    if (relay) settings.relayUrl = relay;
    settings.pair = { code: keys.code, roomId: keys.roomId, keyB64: keys.keyB64, at: Date.now() };
    settings.demo = false; saveSettings();
    $("pairCode").value = "";
    await startConnection();
  } catch (ex) { err.hidden = false; err.textContent = ex.message; }
  finally { btn.disabled = false; btn.textContent = "Pair"; }
});
$("pairCode").addEventListener("input", (e) => {
  const raw = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 12);
  e.target.value = raw.replace(/(.{4})(?=.)/g, "$1-");
});
$("demoBtn").addEventListener("click", async () => { settings.demo = true; saveSettings(); await startConnection(); });
$("settingsBtn").addEventListener("click", openSettings);
$("connPill").addEventListener("click", openSettings);
$("closeSettings").addEventListener("click", closeSettings);
$("sheetBackdrop").addEventListener("click", closeSettings);
$("notifyToggle").addEventListener("change", async (e) => {
  if (e.target.checked) {
    if (!("Notification" in window)) { toast("This browser doesn't support notifications."); e.target.checked = false; return; }
    const p = await Notification.requestPermission();
    settings.notify = p === "granted";
    if (p !== "granted") toast("Notifications are blocked for this site in the browser's settings.");
  } else settings.notify = false;
  saveSettings(); renderSettings();
});
$("enterToggle").addEventListener("change", (e) => { settings.enterSends = e.target.checked; saveSettings(); });
$("saveRelay").addEventListener("click", async () => {
  settings.relayUrl = $("relayInput").value.trim() || DEFAULT_RELAY; saveSettings();
  if (!settings.demo) { await startConnection(); toast("Reconnecting to " + settings.relayUrl); }
  else toast("Saved. The demo doesn't use the relay.");
});
$("toggleDemo").addEventListener("click", async () => {
  settings.demo = !settings.demo; saveSettings(); closeSettings(); go("#/", true);
  if (settings.demo || settings.pair) await startConnection(); else { stopConnection(); store.reset(); renderAll(); }
});
$("unpairBtn").addEventListener("click", async () => {
  if (!confirm("Unpair this device? You'll need a new code from the watch to reconnect.")) return;
  settings.pair = null; settings.demo = false; saveSettings(); closeSettings();
  stopConnection(); store.reset(); go("#/", true); renderAll();
});
$("newBtn").addEventListener("click", () => { composeRecipient = null; composeChips = []; go("#/new"); });
$("toDone").addEventListener("click", (e) => { e.preventDefault(); confirmRecipients(); });
$("backBtn").addEventListener("click", () => { if (history.length > 1 && history.state !== "root") history.back(); else go("#/", true); });
$("search").addEventListener("input", renderList);
$("toInput").addEventListener("input", renderSuggest);
$("toInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault(); const q = e.target.value.trim();
    if (!q) { if (composeChips.length) confirmRecipients(); return; }
    if (splitRecipients(q).length > 1) { addTyped(q); return; }
    const first = $("toSuggest").querySelector(".thread-item"); if (first) first.click(); else if (looksLikePhone(q)) pickRecipient(q, null);
  } else if (e.key === "," && looksLikePhone(e.target.value.trim())) { e.preventDefault(); pickRecipient(e.target.value.trim(), null); }
  else if (e.key === "Backspace" && !e.target.value && composeChips.length) { composeChips.pop(); renderSuggest(); renderMessages(true); updateSendButton(); }
});
$("msgInput").addEventListener("input", () => { autosize(); updateSendButton(); });
$("msgInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && settings.enterSends && !e.isComposing) { e.preventDefault(); doSend(); }
});
$("composer").addEventListener("submit", (e) => { e.preventDefault(); doSend(); });
$("attachBtn").addEventListener("click", () => $("fileInput").click());
$("fileInput").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
document.addEventListener("paste", (e) => {
  if (route.view === "list" || !e.clipboardData) return;
  const files = [...e.clipboardData.items].filter(i => i.kind === "file" && i.type.startsWith("image/")).map(i => i.getAsFile()).filter(Boolean);
  if (files.length) { e.preventDefault(); addFiles(files); }
});
let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
$("threadPane").addEventListener("dragenter", (e) => { if (!hasFiles(e) || route.view === "list") return; e.preventDefault(); dragDepth++; $("dropZone").hidden = false; });
$("threadPane").addEventListener("dragover", (e) => { if (!hasFiles(e) || route.view === "list") return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
$("threadPane").addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("dropZone").hidden = true; } });
$("threadPane").addEventListener("drop", (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth = 0; $("dropZone").hidden = true; addFiles(e.dataTransfer.files); });
window.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener("drop", (e) => { if (hasFiles(e)) e.preventDefault(); });
$("viewerClose").addEventListener("click", closeViewer);
$("viewer").addEventListener("click", (e) => { if (e.target.id === "viewer" || e.target.classList.contains("viewer-body")) closeViewer(); });
window.addEventListener("popstate", onRoute);
window.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (popEl) closePop(); else if (!$("viewer").hidden) closeViewer(); else if (!$("settings").hidden) closeSettings(); else if (route.view !== "list") go("#/", true); } });

// service worker (offline shell + notifications)
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("message", (e) => { if (e.data && e.data.openThread) go("#/t/" + encodeURIComponent(e.data.openThread)); });
}

// boot
route = parseHash();
history.replaceState("root", "", location.hash || "#/");
if (settings.demo || settings.pair) startConnection().then(onRoute); else renderAll();
window.__tether = { store, settings, media, closePop, get conn() { return conn; }, get tray() { return tray; }, formatPairCode };
