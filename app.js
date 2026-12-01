"use strict";

const C = window.KANTINE;
const API = C.proxy.replace(/\/$/, "") + "/v1";
const CANTEEN = 7;                 // Bessa-Bestellart "Kantine"
const DEAD = [2, 3, 6, 7, 9];      // abgebrochen, fehlgeschlagen, abgelaufen, abgelehnt, storniert
const META_TTL = 24 * 3600e3;      // Abholzeiten und Fristen: einmal am Tag laden
const MENU_TTL = 15 * 60e3;        // Speiseplan eines Tages: höchstens alle 15 Minuten
const DAYS_TTL = 5 * 60e3;         // Tagesliste beim Zurückkehren zur Seite

const ALLERGENS = {
  A: "Glutenhaltiges Getreide", B: "Krebstiere", C: "Eier", D: "Fisch", E: "Erdnüsse",
  F: "Soja", G: "Milch und Laktose", H: "Schalenfrüchte", L: "Sellerie", M: "Senf",
  N: "Sesam", O: "Sulfite", P: "Lupinen", R: "Weichtiere",
};

const $ = (s) => document.querySelector(s);
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.flat().filter((k) => k != null && k !== false && k !== ""));
  return e;
}

// ---------- Speicher ----------
const store = {
  get(k, fallback = null) { try { return JSON.parse(localStorage.getItem("kantine." + k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { try { localStorage.setItem("kantine." + k, JSON.stringify(v)); } catch {} },
  del(k) { localStorage.removeItem("kantine." + k); },
};

const DEFAULTS = { allergens: true, hideSoldOut: false, quickOrder: false, apprentice: false, waitMode: "app", theme: "auto", large: false };
const settings = { ...DEFAULTS, ...store.get("settings", {}) };

const state = {
  token: localStorage.getItem("kantine.token"),
  meta: null,       // {user, slots, cfg, at}
  days: [],         // [{date, orders}]
  current: null,
  ask: null,        // {id, kind: "order" | "cancel"}
  busy: false,
  stamp: null,
  loadedAt: 0,
};

// ---------- Format ----------
const euro = new Intl.NumberFormat("de-AT", { style: "currency", currency: "EUR" });
// Lehrlingspreis: nur Anzeige, Bessa verrechnet den Normalpreis
const money = (v) => euro.format(settings.apprentice ? Number(v) / 2 : Number(v));
const parseDate = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const hhmm = (d) => d.toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" });
const longDate = (d) => d.toLocaleDateString("de-AT", { weekday: "long", day: "numeric", month: "long" });
const shortWd = (d) => d.toLocaleDateString("de-AT", { weekday: "short" }).replace(".", "");
const weekday = (d) => d.toLocaleDateString("de-AT", { weekday: "long" });
function monday(d) { const m = new Date(d); m.setHours(0, 0, 0, 0); m.setDate(m.getDate() - ((m.getDay() + 6) % 7)); return m; }
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / 864e5 + 1) / 7);
}
const dayDiff = (d) => Math.round((parseDate(dayKey(d)) - parseDate(dayKey(new Date()))) / 864e5);
function relDay(d) {
  const diff = dayDiff(d);
  if (diff === 0) return "heute";
  if (diff === 1) return "morgen";
  if (diff > 1 && diff < 7) return weekday(d);
  return longDate(d);
}

// ---------- API ----------
class ApiError extends Error {}

async function api(path, opts = {}) {
  const headers = { "Accept-Language": "de" };
  if (opts.body) headers["Content-Type"] = "application/json";
  if (state.token) headers.Authorization = "Token " + state.token;
  let res;
  try {
    res = await fetch(API + path, { ...opts, headers });
  } catch {
    throw new ApiError("Keine Verbindung. Prüfe dein Internet und versuche es nochmal.");
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && state.token) {
    logout("Du wurdest abgemeldet. Bitte melde dich neu an.");
    throw new ApiError("Abgemeldet.");
  }
  if (!res.ok) {
    const e = new ApiError(serverText(data) || (res.status >= 500
      ? `Bessa antwortet gerade nicht (Fehler ${res.status}). Versuche es gleich nochmal.`
      : `Das hat nicht geklappt (Fehler ${res.status}).`));
    e.status = res.status;
    throw e;
  }
  return data;
}
function serverText(d) {
  if (!d || typeof d !== "object") return "";
  if (typeof d.detail === "string") return d.detail;
  const first = Object.values(d).flat()[0];
  return typeof first === "string" ? first : "";
}
async function all(path) {
  let out = [], next = path;
  while (next) {
    const d = await api(next);
    out = out.concat(d.results || []);
    next = d.next ? d.next.replace(/^https?:\/\/[^/]+\/v1/, "") : null;
  }
  return out;
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

// ---------- Anmeldung ----------
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.currentTarget, btn = f.querySelector("button"), err = $("#login-error");
  const code = f.code.value.trim(), password = f.password.value;
  err.hidden = true;
  if (!code || !password) { err.textContent = "Bitte Personalnummer und Passwort eingeben."; err.hidden = false; return; }
  btn.disabled = true;
  btn.textContent = "Wird angemeldet …";
  try {
    const d = await api("/auth/login/", {
      method: "POST",
      body: JSON.stringify({ email: `${C.prefix}-${code}@bessa.app`, password }),
    });
    state.token = d.key;
    localStorage.setItem("kantine.token", d.key);
    f.password.value = "";
    await start();
  } catch (x) {
    err.textContent = x.status === 400 ? "Personalnummer oder Passwort stimmt nicht." : x.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Anmelden";
  }
});

$("#logout").addEventListener("click", async () => {
  await Promise.all(waits().filter((w) => w.sid).map((w) => watcher("/watch/" + w.sid, { method: "DELETE" }).catch(() => {})));
  api("/auth/logout/", { method: "POST", body: "{}" }).catch(() => {});
  logout();
});

function clearCache() {
  for (const k of Object.keys(localStorage)) if (k.startsWith("kantine.menu.") || k === "kantine.meta") localStorage.removeItem(k);
}

function logout(msg) {
  state.token = null;
  state.meta = null;
  state.current = null;
  store.del("token");
  store.del("wait");
  clearCache();
  show("login");
  const err = $("#login-error");
  err.textContent = msg || "";
  err.hidden = !msg;
}

function show(id) {
  for (const s of ["login", "main", "settings"]) $("#" + s).hidden = s !== id;
  window.scrollTo(0, 0);
}

// ---------- Daten ----------
async function loadMeta(force) {
  const cached = store.get("meta");
  if (!force && cached && Date.now() - cached.at < META_TTL) return cached;
  const [user, slots, conf] = await Promise.all([
    api("/auth/user/"),
    all(`/venues/${C.venue}/menu/order/slots/?order_type=${CANTEEN}`),
    api(`/venues/${C.venue}/config/`),
  ]);
  const byDay = {};
  for (const s of slots) {
    const cur = byDay[s.weekday];
    if (!cur || s.from_hour < cur.from) byDay[s.weekday] = { from: s.from_hour, to: s.to_hour };
  }
  const c = conf.configurations.find((x) => x.type === CANTEEN) || {};
  const meta = {
    at: Date.now(),
    user: { first_name: user.first_name, last_name: user.last_name, email: user.email },
    slots: byDay,
    cfg: {
      preorder_delta: c.preorder_delta ?? 3600,
      cancellation_cutoff: c.cancellation_cutoff ?? 3600,
      allow_cancel: c.allow_cancel !== false,
    },
  };
  store.set("meta", meta);
  return meta;
}

async function start() {
  show("main");
  $("#day-title").textContent = "";
  $("#day-info").textContent = "Speiseplan wird geladen …";
  $("#dishes").replaceChildren();
  try {
    state.meta = await loadMeta();
    await loadDays();
    checkWaits();
  } catch (x) {
    if (!state.token) return;
    $("#day-info").textContent = x.message;
    $("#dishes").replaceChildren(el("li", { class: "empty" }, el("button", { onclick: start }, "Nochmal versuchen")));
  }
}

async function loadDays() {
  const days = await all(`/venues/${C.venue}/menu/dates/`);
  // Nur das Nötigste behalten
  state.days = days.map((d) => ({
    date: d.date,
    orders: (d.orders || []).map((o) => ({
      id: o.id, order_state: o.order_state, total: o.total,
      items: o.items.map((i) => ({ article: i.article, name: i.name })),
    })),
  })).sort((a, b) => a.date.localeCompare(b.date));
  state.loadedAt = Date.now();
  pruneMenus();
  if (!state.days.some((d) => d.date === state.current)) state.current = pickDay();
  render();
}

// Speiseplan eines Tages: aus dem Zwischenspeicher, sonst (oder wenn veraltet) von Bessa
async function menu(date, force) {
  const cached = store.get("menu." + date);
  if (!force && cached && Date.now() - cached.at < MENU_TTL) return cached.items;
  const cats = await all(`/venues/${C.venue}/menu/${CANTEEN}/${date}/`);
  const items = cats.flatMap((c) => c.items || []).map((i) => ({
    id: i.id, name: i.name, description: i.description, price: i.price, vat: i.vat,
    amount_tracking: i.amount_tracking, available_amount: i.available_amount,
  }));
  store.set("menu." + date, { at: Date.now(), items });
  return items;
}
function pruneMenus() {
  const keep = new Set(state.days.map((d) => "kantine.menu." + d.date));
  for (const k of Object.keys(localStorage)) if (k.startsWith("kantine.menu.") && !keep.has(k)) localStorage.removeItem(k);
}

const active = (day) => (day?.orders || []).filter((o) => !DEAD.includes(o.order_state));

// Heute, solange die eigene Bestellung noch abgeholt werden kann; sonst der nächste bestellbare Tag.
function pickDay() {
  const now = new Date(), today = dayKey(now);
  const t = state.days.find((d) => d.date === today);
  const ts = t && times(t.date);
  if (t && active(t).length && ts && now < ts.end) return t.date;
  const open = state.days.find((d) => { const x = times(d.date); return x && now < x.orderUntil; });
  return (open || state.days.find((d) => d.date >= today) || state.days[0])?.date ?? null;
}

// Abholzeit und Fristen für einen Tag
function times(date) {
  const d = parseDate(date);
  const s = state.meta?.slots[d.getDay() || 7];
  if (!s) return null;
  const at = (hms) => { const [h, m] = hms.split(":").map(Number); const x = new Date(d); x.setHours(h, m, 0, 0); return x; };
  const start = at(s.from), end = at(s.to), cfg = state.meta.cfg;
  return {
    start, end,
    orderUntil: new Date(start - cfg.preorder_delta * 1000),
    cancelUntil: new Date(start - cfg.cancellation_cutoff * 1000),
  };
}

// ---------- Text der Gerichte ----------
// Bessa liefert z. B. "Suppe / Soup(GLM) Hauptgericht / Main dish(AC) Muffin(ACGHO)".
// Wir zeigen nur den deutschen Teil jedes Gangs.
const AL_RE = /\(([A-Z]+)(?:\)|(?=\s|$))/g;
const EN_RE = /\b(with|and|served|of|on|the|in a)\b/i;

function germanTail(s) {
  // Englischer Text, an den der nächste deutsche Gang ohne Trennzeichen angehängt ist:
  // der deutsche Teil beginnt beim ersten großgeschriebenen Wort (nicht nach "Wort- ").
  const w = s.split(/\s+/);
  for (let i = 1; i < w.length; i++) {
    if (/^["„]?[A-ZÄÖÜ]/.test(w[i]) && !w[i - 1].endsWith("-")) return w.slice(i).join(" ");
  }
  return "";
}
const tidy = (s) => s.replace(/\s+/g, " ").replace(/(\p{L})- (?=\p{Lu})/gu, "$1-").trim();

function courses(text) {
  const chunks = [];
  let last = 0, m;
  AL_RE.lastIndex = 0;
  while ((m = AL_RE.exec(text))) { chunks.push({ t: text.slice(last, m.index), al: m[1] }); last = AL_RE.lastIndex; }
  if (text.slice(last).trim()) chunks.push({ t: text.slice(last), al: "", tail: true });

  const out = [];
  for (const c of chunks) {
    const parts = c.t.split(" / ").map((p) => p.trim()).filter(Boolean);
    if (!parts.length) continue;
    const found = [parts[0]];
    for (let i = 1; i < parts.length - 1; i++) { const de = germanTail(parts[i]); if (de) found.push(de); }
    if (c.tail && parts.length > 1) {
      const de = germanTail(parts[parts.length - 1]);
      if (de && !EN_RE.test(de)) found.push(de);
    }
    found.forEach((de, i) => out.push({ de: tidy(de), al: i === found.length - 1 ? c.al : "" }));
  }
  const list = out.filter((c) => c.de);
  // Hauptspeise: bei drei oder mehr Gängen die mittleren, sonst der erste
  list.forEach((c, i) => { c.main = list.length >= 3 ? i > 0 && i < list.length - 1 : i === 0; });
  return list;
}

function dishName(raw) {
  const m = raw.match(/^M(\d+)\s+(.*)$/);
  if (m) return { no: "M" + m[1], name: m[2] };
  return { no: "", name: raw.replace(/^KNAPP\s*-\s*/i, "") };
}
const fullName = (raw) => { const n = dishName(raw); return n.no ? `${n.no} ${n.name}` : n.name; };

// ---------- Darstellung ----------
function applySettings() {
  const root = document.documentElement;
  if (settings.theme === "auto") delete root.dataset.theme; else root.dataset.theme = settings.theme;
  if (settings.large) root.dataset.size = "large"; else delete root.dataset.size;
  root.classList.toggle("no-allergens", !settings.allergens);
  const bg = getComputedStyle(root).getPropertyValue("--tile").trim();
  document.querySelector('meta[name="theme-color"]').setAttribute("content", bg);
  for (const input of document.querySelectorAll("[data-setting].switch")) input.checked = !!settings[input.dataset.setting];
  for (const seg of document.querySelectorAll(".seg[data-setting]")) {
    for (const b of seg.querySelectorAll("button")) b.setAttribute("aria-checked", String(b.dataset.value === settings[seg.dataset.setting]));
  }
}

function render() {
  renderIntro();
  renderWeeks();
  renderDay();
}

function renderIntro() {
  const u = state.meta?.user;
  if (!u) return;
  const h = new Date().getHours();
  const hello = h < 5 ? "Gute Nacht" : h < 10 ? "Guten Morgen" : h < 14 ? "Mahlzeit" : h < 18 ? "Guten Tag" : "Guten Abend";
  $("#hello").textContent = `${hello}, ${u.first_name}!`;

  // Nächstes Essen
  const now = new Date();
  const next = state.days.find((d) => { const t = times(d.date); return active(d).length && (!t || now < t.end); });
  const nextEl = $("#next");
  nextEl.replaceChildren();
  if (next) {
    const t = times(next.date);
    const names = active(next).flatMap((o) => o.items.map((i) => fullName(i.name))).join(" und ");
    const when = relDay(parseDate(next.date));
    nextEl.append(`${when[0].toUpperCase() + when.slice(1)} gibt es `, el("strong", {}, names),
      t ? `, abholen ab ${hhmm(t.start)} Uhr.` : ".");
  } else {
    const open = state.days.some((d) => { const t = times(d.date); return t && now < t.orderUntil; });
    nextEl.textContent = open ? "Für die nächsten Tage ist noch nichts bestellt." : "Gerade ist nichts bestellt.";
  }

  // Diese Woche
  const mon = monday(now);
  const from = dayKey(mon), to = dayKey(new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6));
  const week = state.days.filter((d) => d.date >= from && d.date <= to).flatMap(active);
  const sum = week.reduce((s, o) => s + Number(o.total), 0);
  const n = week.reduce((s, o) => s + o.items.length, 0);
  $("#week-sum").textContent = n ? `Diese Woche: ${n} ${n === 1 ? "Menü" : "Menüs"} für ${money(sum)}.` : "";
}

function renderWeeks() {
  const nav = $("#weeks");
  const thisMon = monday(new Date());
  const groups = new Map();
  for (const day of state.days) {
    const key = dayKey(monday(parseDate(day.date)));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(day);
  }
  const now = new Date();
  nav.replaceChildren(...[...groups].map(([mon, days]) => {
    const diff = Math.round((parseDate(mon) - thisMon) / (7 * 864e5));
    const label = diff === 0 ? "Diese Woche" : diff === 1 ? "Nächste Woche" : `Kalenderwoche ${isoWeek(parseDate(mon))}`;
    return el("div", { class: "week" },
      el("h3", {}, label),
      el("div", { class: "days" }, days.map((day) => {
        const d = parseDate(day.date), t = times(day.date);
        const names = active(day).flatMap((o) => o.items.map((i) => dishName(i.name)));
        const cls = [names.length && "ordered", t && now > t.end && "past"].filter(Boolean).join(" ");
        return el("button", {
          class: cls,
          "aria-pressed": String(day.date === state.current),
          "aria-label": longDate(d) + (names.length ? ", bestellt: " + names.map((n) => n.no || n.name).join(", ") : ""),
          onclick: () => { state.current = day.date; state.ask = null; renderWeeks(); renderDay(); },
        }, el("span", { class: "wd" }, shortWd(d)), el("span", { class: "num" }, String(d.getDate())),
           el("span", { class: "tag", "aria-hidden": "true" }, names.map((n) => n.no || "•").join("+")));
      })));
  }));
}

async function renderDay(force) {
  const date = state.current;
  const title = $("#day-title"), info = $("#day-info"), list = $("#dishes");
  if (!date) {
    title.textContent = "Kein Speiseplan";
    info.textContent = "Für die nächsten Tage ist noch nichts eingetragen. Schau später wieder vorbei.";
    list.replaceChildren();
    return;
  }
  const day = state.days.find((d) => d.date === date);
  const mine = active(day);
  const t = times(date);
  const now = new Date();
  const canOrder = !!t && now < t.orderUntil;
  const canCancel = !!t && now < t.cancelUntil && state.meta.cfg.allow_cancel;

  title.textContent = longDate(parseDate(date));
  const pickup = t ? `Abholung ${hhmm(t.start)} bis ${hhmm(t.end)} Uhr.` : "";
  info.replaceChildren();
  if (mine.length) {
    info.append("Bestellt: ", el("strong", {}, mine.flatMap((o) => o.items.map((i) => fullName(i.name))).join(", ")), ". ", pickup,
      canCancel ? ` Stornieren bis ${relDay(t.cancelUntil)}, ${hhmm(t.cancelUntil)} Uhr.` : "");
  } else if (!t) {
    info.append("An diesem Tag gibt es keine Abholung.");
  } else if (canOrder) {
    info.append(`Bestellen bis ${relDay(t.orderUntil)}, ${hhmm(t.orderUntil)} Uhr. `, pickup);
  } else {
    info.append(`Bestellschluss war um ${hhmm(t.orderUntil)} Uhr.`);
  }

  if (list.dataset.date !== date) list.replaceChildren(el("li", { class: "empty" }, "Wird geladen …"));
  list.dataset.date = date;
  let items;
  try {
    items = await menu(date, force);
  } catch (x) {
    if (state.current !== date) return;
    list.replaceChildren(el("li", { class: "empty" }, x.message, " ",
      el("button", { onclick: () => renderDay() }, "Nochmal versuchen")));
    return;
  }
  if (state.current !== date) return;

  const ctx = { date, mine, canOrder, canCancel };
  const rows = items
    .map((it) => ({ it, order: mine.find((o) => o.items.some((i) => i.article === it.id)) }))
    .filter(({ it, order }) => !(settings.hideSoldOut && !order && isSoldOut(it) && !waitFor(date, it.id)));
  if (!items.length) list.replaceChildren(el("li", { class: "empty" }, "Für diesen Tag gibt es noch kein Menü."));
  else if (!rows.length) list.replaceChildren(el("li", { class: "empty" }, "Alle Menüs sind ausverkauft."));
  else list.replaceChildren(...rows.map(({ it, order }) => dishRow(it, order, ctx)));
  state.stamp = null;
}

const isSoldOut = (it) => it.amount_tracking && Number(it.available_amount) <= 0;

function dishRow(it, order, { date, mine, canOrder, canCancel }) {
  const { no, name } = dishName(it.name);
  const full = fullName(it.name);
  const soldout = !order && isSoldOut(it);
  const asking = state.ask && state.ask.id === it.id;
  const left = Number(it.available_amount);
  const close = () => { state.ask = null; renderDay(); };

  let act;
  if (order) {
    if (asking && state.ask.kind === "cancel") {
      act = el("div", { class: "act ask" },
        el("span", { class: "note" }, state.busy ? "Wird storniert …" : "Stornieren?"),
        el("button", { class: "alarm primary", disabled: state.busy, onclick: () => cancel(order, full) }, "Ja"),
        el("button", { class: "quiet", disabled: state.busy, onclick: close }, "Nein"));
    } else {
      act = el("div", { class: "act" },
        el("span", { class: "note" }, "Bestellt"),
        canCancel && el("button", { class: "alarm", disabled: state.busy, onclick: () => { state.ask = { id: it.id, kind: "cancel" }; renderDay(); } }, "Stornieren"));
    }
  } else if (soldout && canOrder) {
    const w = waitFor(date, it.id);
    act = w
      ? el("div", { class: "act" },
        el("span", { class: "note wait" }, "Auf der Warteliste"),
        el("button", { class: "quiet", onclick: () => unwait(w) }, "Entfernen"))
      : el("div", { class: "act" },
        el("span", { class: "note" }, "Ausverkauft"),
        el("button", { title: "Bestellen, sobald eine Portion frei wird", onclick: () => addWait(it, date, full) }, "Auf Warteliste"));
  } else if (soldout) {
    act = el("div", { class: "act" }, el("span", { class: "note" }, "Ausverkauft"));
  } else if (canOrder) {
    if (asking && state.ask.kind === "order") {
      act = el("div", { class: "act ask" },
        el("span", { class: "note" }, state.busy ? "Wird bestellt …" : mine.length ? "Zusätzlich bestellen?" : `Für ${money(it.price)} bestellen?`),
        el("button", { class: "primary", disabled: state.busy, onclick: () => place(it, date, full) }, "Ja"),
        el("button", { class: "quiet", disabled: state.busy, onclick: close }, "Nein"));
    } else {
      const ask = () => {
        if (settings.quickOrder && !mine.length) return place(it, date, full);
        state.ask = { id: it.id, kind: "order" };
        renderDay();
      };
      act = el("div", { class: "act" },
        el("span", { class: "note" }, it.amount_tracking && left <= 30 ? `Noch ${left} ${left === 1 ? "Portion" : "Portionen"}` : ""),
        el("button", { disabled: state.busy, onclick: ask }, "Bestellen"));
    }
  } else {
    act = el("div", { class: "act" });
  }

  const cs = courses(it.description || "");
  return el("li", { class: ["dish", !no && "nonum", order && "ticket", soldout && "soldout", order && state.stamp === it.id && "stamp"].filter(Boolean).join(" ") },
    el("div", { class: "card" },
      no && el("div", { class: "no" }, no),
      el("div", {},
        el("h4", {}, el("span", {}, name), el("span", { class: "price" }, money(it.price))),
        cs.length > 0 && el("ul", {}, cs.map((c) => el("li", { class: c.main ? "main" : null }, c.de,
          c.al && el("abbr", { title: "Allergene: " + [...c.al].map((k) => ALLERGENS[k] || k).join(", ") }, c.al)))),
        act)));
}

// ---------- Aktionen ----------
function orderBody(it, t) {
  const now = new Date().toISOString();
  const u = state.meta.user;
  return {
    uuid: crypto.randomUUID(), created: now, updated: now,
    order_type: CANTEEN,
    items: [{
      article: it.id, course_group: null, modifiers: [], uuid: crypto.randomUUID(),
      name: it.name, description: it.description, price: String(it.price),
      amount: 1, vat: String(it.vat), comment: "",
    }],
    table: null, total: Number(it.price), tip: 0, currency: "EUR", venue: C.venue,
    states: [], order_state: 1, date: t.start.toISOString(), payment_method: "payroll",
    customer: { first_name: u.first_name, last_name: u.last_name, email: u.email, newsletter: false },
    preorder: false, delivery_fee: 0, cash_box_table_name: null, take_away: false,
  };
}

async function place(it, date, name) {
  const t = times(date);
  if (!t || new Date() >= t.orderUntil) { toast("Der Bestellschluss für diesen Tag ist vorbei."); state.ask = null; return render(); }
  state.busy = true;
  state.ask = { id: it.id, kind: "order" };
  renderDay();
  let ok = false;
  try {
    await api("/user/orders/", { method: "POST", body: JSON.stringify(orderBody(it, t)) });
    ok = true;
    state.stamp = it.id;
    toast(`Bestellt: ${name} für ${longDate(parseDate(date))}.`);
  } catch (x) {
    toast(x.message);
  }
  state.busy = false; state.ask = null;
  await refresh(ok ? date : null);
}

async function cancel(order, name) {
  state.busy = true; renderDay();
  let ok = false;
  try {
    await api(`/user/orders/${order.id}/cancel/`, { method: "PATCH", body: "{}" });
    ok = true;
    toast(`Storniert: ${name}.`);
  } catch (x) {
    toast(x.message);
  }
  state.busy = false; state.ask = null;
  await refresh(ok ? state.current : null);
}

// Nach einer Änderung: Tagesliste neu und den betroffenen Tag frisch laden (Portionen)
async function refresh(changedDate) {
  if (changedDate) store.del("menu." + changedDate);
  try { await loadDays(); } catch (x) { toast(x.message); render(); }
}

// ---------- Warteliste ----------
// Ausverkaufte Menüs vormerken und bestellen, sobald wieder eine Portion frei ist.
// "app": diese Seite prüft alle 30 s, solange sie offen ist.
// "server": der Warteliste-Worker prüft auch bei geschlossener App (er bekommt dafür den Token).
const WAIT_EVERY = 30e3;
const waits = () => store.get("wait", []);
const setWaits = (ws) => store.set("wait", ws);
const waitFor = (date, article) => waits().find((w) => w.date === date && w.article === article);
const serverMode = () => !!C.watcher && settings.waitMode === "server";

async function watcher(path, opts = {}) {
  const headers = { Authorization: "Token " + state.token };
  if (opts.body) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(C.watcher.replace(/\/$/, "") + path, { ...opts, headers });
  } catch {
    throw new ApiError("Der Warteliste-Server ist nicht erreichbar.");
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(serverText(data) || `Warteliste: Fehler ${res.status}.`);
  return data;
}

async function register(w) {
  const t = times(w.date);
  const it = (await menu(w.date)).find((i) => i.id === w.article);
  if (!t || !it) throw new ApiError("Das Menü gibt es nicht mehr.");
  const r = await watcher("/watch", { method: "POST", body: JSON.stringify({ date: w.date, article: w.article, name: w.name, until: w.until, body: orderBody(it, t) }) });
  return r.id;
}

async function addWait(it, date, name) {
  const t = times(date);
  if (!t || Date.now() >= t.orderUntil) return toast("Der Bestellschluss für diesen Tag ist vorbei.");
  const w = { date, article: it.id, name, until: +t.orderUntil };
  if (serverMode()) {
    try { w.sid = await register(w); } catch (x) { return toast(x.message); }
  }
  setWaits([...waits(), w]);
  toast(`Auf der Warteliste: ${name}. Bestellt wird, sobald eine Portion frei ist.`);
  renderDay();
  scheduleWaits();
}

function unwait(w, quiet) {
  setWaits(waits().filter((x) => !(x.date === w.date && x.article === w.article)));
  if (w.sid) watcher("/watch/" + w.sid, { method: "DELETE" }).catch(() => {});
  if (!quiet) renderDay();
}

const ordered = (date, article) => active(state.days.find((d) => d.date === date)).some((o) => o.items.some((i) => i.article === article));

// Nur-App-Modus: selbst nachsehen und bestellen
async function checkLocal() {
  let changed = false;
  const byDate = new Map();
  for (const w of waits().filter((x) => !x.sid)) byDate.set(w.date, [...(byDate.get(w.date) || []), w]);
  for (const [date, ws] of byDate) {
    const t = times(date);
    const live = ws.filter((w) => {
      if (Date.now() < w.until && !ordered(date, w.article)) return true;
      unwait(w, true);
      if (Date.now() >= w.until) toast(`Warteliste: Für ${w.name} ist der Bestellschluss vorbei.`);
      changed = true;
      return false;
    });
    if (!live.length || !t) continue;
    const items = await menu(date, true);
    for (const w of live) {
      const it = items.find((i) => i.id === w.article);
      if (!it) { unwait(w, true); changed = true; continue; }
      if (isSoldOut(it)) continue;
      try {
        await api("/user/orders/", { method: "POST", body: JSON.stringify(orderBody(it, t)) });
        toast(`Von der Warteliste bestellt: ${w.name} für ${longDate(parseDate(date))}.`);
        state.stamp = it.id;
      } catch (x) {
        toast(`Warteliste: ${w.name} konnte nicht bestellt werden. ${x.message}`);
      }
      unwait(w, true);
      changed = true;
      store.del("menu." + date);
    }
  }
  return changed;
}

// Server-Modus: Ergebnisse abholen
async function checkServer() {
  const mine = waits().filter((w) => w.sid);
  if (!mine.length) return false;
  const list = await watcher("/watch");
  let changed = false;
  for (const w of mine) {
    const s = list.find((x) => x.id === w.sid);
    if (s && s.status === "waiting") continue;
    if (s?.status === "ordered") toast(`Von der Warteliste bestellt: ${w.name} für ${longDate(parseDate(w.date))}.`);
    else if (s?.status === "expired") toast(`Warteliste: Für ${w.name} ist der Bestellschluss vorbei.`);
    else if (s?.status === "failed") toast(`Warteliste: ${w.name} konnte nicht bestellt werden. ${s.msg}`);
    unwait(w, true);
    store.del("menu." + w.date);
    changed = true;
  }
  return changed;
}

let waitTimer = null, waitBusy = false;
async function checkWaits() {
  if (waitBusy || state.busy || !state.token || !state.meta || document.visibilityState !== "visible") return;
  waitBusy = true;
  try {
    const a = await checkLocal();
    const b = await checkServer().catch(() => false);
    if (a || b) await refresh();
  } catch {}
  waitBusy = false;
  scheduleWaits();
}
function scheduleWaits() {
  clearTimeout(waitTimer);
  waitTimer = waits().length ? setTimeout(checkWaits, WAIT_EVERY) : null;
}

// Moduswechsel: Wünsche zum Server bringen oder von dort zurückholen
async function moveWaits() {
  const ws = waits();
  for (const w of ws) {
    if (serverMode() && !w.sid) {
      try { w.sid = await register(w); } catch (x) { toast(x.message); }
    } else if (!serverMode() && w.sid) {
      watcher("/watch/" + w.sid, { method: "DELETE" }).catch(() => {});
      delete w.sid;
    }
  }
  setWaits(ws);
}

// ---------- Einstellungen ----------
function saveSettings() { store.set("settings", settings); applySettings(); }

$("#open-settings").addEventListener("click", () => {
  const u = state.meta?.user;
  if (u) {
    const nr = (u.email.match(/-(\d+)@/) || [])[1];
    const last = u.last_name ? u.last_name[0] + u.last_name.slice(1).toLowerCase() : "";
    $("#account").replaceChildren(`${u.first_name} ${last}`.trim(), nr ? el("span", {}, `, Personalnummer ${nr}`) : "");
  }
  show("settings");
});
$("#close-settings").addEventListener("click", () => { show("main"); renderIntro(); renderDay(); });

for (const input of document.querySelectorAll("[data-setting].switch")) {
  input.addEventListener("change", () => { settings[input.dataset.setting] = input.checked; saveSettings(); renderMonth(); });
}
for (const seg of document.querySelectorAll(".seg[data-setting]")) {
  seg.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-value]");
    if (!b) return;
    settings[seg.dataset.setting] = b.dataset.value;
    saveSettings();
    if (seg.dataset.setting === "waitMode") moveWaits();
  });
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applySettings);

let monthSum = null;
function renderMonth() {
  if (!monthSum) return;
  const { n, sum, month } = monthSum;
  $("#month-sum").textContent = n ? `${month}: ${n} ${n === 1 ? "Menü" : "Menüs"} für ${money(sum)}.` : `Im ${month} ist noch nichts bestellt.`;
}

$("#load-month").addEventListener("click", async (e) => {
  const btn = e.currentTarget, out = $("#month-sum");
  btn.disabled = true;
  out.textContent = "Wird geladen …";
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth(), 1), lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  try {
    const orders = (await all(`/user/orders/?start=${dayKey(first)}&end=${dayKey(lastDay)}`))
      .filter((o) => o.venue === C.venue && !DEAD.includes(o.order_state));
    const n = orders.reduce((s, o) => s + o.items.length, 0);
    const sum = orders.reduce((s, o) => s + Number(o.total), 0);
    monthSum = { n, sum, month: now.toLocaleDateString("de-AT", { month: "long" }) };
    renderMonth();
    btn.hidden = true;
  } catch (x) {
    out.textContent = x.message;
    btn.disabled = false;
  }
});

$("#clear-cache").addEventListener("click", async () => {
  clearCache();
  try {
    state.meta = await loadMeta(true);
    await loadDays();
    toast("Zwischenspeicher geleert.");
  } catch (x) { toast(x.message); }
});

$("#allergens").append(...Object.entries(ALLERGENS).flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));

// Beim Zurückkehren zur Seite die Tagesliste auffrischen (z. B. wenn der Plan für nächste Woche erscheint)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (state.meta && !state.busy && Date.now() - state.loadedAt > DAYS_TTL) refresh();
  checkWaits();
});

applySettings();
$("#wait-row").hidden = !C.watcher;
if (state.token) start();
else show("login");
