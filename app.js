"use strict";

const C = window.KANTINE;
const API = C.proxy.replace(/\/$/, "") + "/v1";
const CANTEEN = 7;                 // Bessa order type "Kantine"
const DEAD = [2, 3, 6, 7, 9];      // abgebrochen, fehlgeschlagen, abgelaufen, abgelehnt, storniert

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
  e.append(...kids.flat().filter((k) => k != null && k !== false));
  return e;
}

const state = {
  token: localStorage.getItem("kantine.token"),
  user: null,
  days: [],         // [{date, orders}]
  slots: {},        // ISO-Wochentag -> {from, to}
  cfg: null,        // Kantinen-Einstellungen (Fristen)
  menus: {},        // date -> Promise<items>
  current: null,
  ask: null,        // {id, kind: "order" | "cancel"}
  busy: false,
  stamp: null,      // Artikel-ID, die gerade bestellt wurde
  loadedAt: 0,
};

// ---------- Format ----------
const euro = new Intl.NumberFormat("de-AT", { style: "currency", currency: "EUR" });
const parseDate = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const clock = (d) => d.toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" }) + " Uhr";
const longDate = (d) => d.toLocaleDateString("de-AT", { weekday: "long", day: "numeric", month: "long" });
const shortWd = (d) => d.toLocaleDateString("de-AT", { weekday: "short" }).replace(".", "");
function monday(d) { const m = new Date(d); m.setHours(0, 0, 0, 0); m.setDate(m.getDate() - ((m.getDay() + 6) % 7)); return m; }
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / 864e5 + 1) / 7);
}
function relDay(d) {
  const diff = Math.round((parseDate(dayKey(d)) - parseDate(dayKey(new Date()))) / 864e5);
  if (diff === 0) return "heute";
  if (diff === 1) return "morgen";
  if (diff < 7) return d.toLocaleDateString("de-AT", { weekday: "long" });
  return longDate(d);
}

// ---------- API ----------
class ApiError extends Error {}

async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json", "Accept-Language": "de" };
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

$("#logout").addEventListener("click", () => {
  api("/auth/logout/", { method: "POST", body: "{}" }).catch(() => {});
  logout();
});

function logout(msg) {
  state.token = null;
  state.user = null;
  state.menus = {};
  state.current = null;
  localStorage.removeItem("kantine.token");
  $("#main").hidden = true;
  $("#login").hidden = false;
  const err = $("#login-error");
  err.textContent = msg || "";
  err.hidden = !msg;
}

// ---------- Daten ----------
async function start() {
  $("#login").hidden = true;
  $("#main").hidden = false;
  $("#day-title").textContent = "";
  $("#day-info").textContent = "Speiseplan wird geladen …";
  $("#dishes").replaceChildren();
  try {
    const [user, slots, conf] = await Promise.all([
      api("/auth/user/"),
      all(`/venues/${C.venue}/menu/order/slots/?order_type=${CANTEEN}`),
      api(`/venues/${C.venue}/config/`),
    ]);
    state.user = user;
    $("#hello").textContent = `Mahlzeit, ${user.first_name}!`;
    state.slots = {};
    for (const s of slots) {
      const cur = state.slots[s.weekday];
      if (!cur || s.from_hour < cur.from) state.slots[s.weekday] = { from: s.from_hour, to: s.to_hour };
    }
    state.cfg = conf.configurations.find((c) => c.type === CANTEEN);
    await loadDays();
  } catch (x) {
    if (!state.token) return;
    $("#day-info").textContent = x.message;
    $("#dishes").replaceChildren(el("li", { class: "empty" },
      el("button", { onclick: start }, "Nochmal versuchen")));
  }
}

async function loadDays() {
  const days = await all(`/venues/${C.venue}/menu/dates/`);
  days.sort((a, b) => a.date.localeCompare(b.date));
  state.days = days;
  state.menus = {};
  state.loadedAt = Date.now();
  if (!days.some((d) => d.date === state.current)) state.current = pickDay();
  for (const d of days) menu(d.date).catch(() => {}); // im Hintergrund vorladen
  render();
}

function menu(date) {
  if (!state.menus[date]) {
    state.menus[date] = all(`/venues/${C.venue}/menu/${CANTEEN}/${date}/`)
      .then((cats) => cats.flatMap((c) => c.items || []));
    state.menus[date].catch(() => delete state.menus[date]);
  }
  return state.menus[date];
}

// Heute, solange die eigene Bestellung noch abgeholt werden kann; sonst der nächste bestellbare Tag.
function pickDay() {
  const now = new Date(), today = dayKey(now);
  const t = state.days.find((d) => d.date === today);
  const ts = t && times(t.date);
  if (t && active(t).length && ts && now < ts.end) return t.date;
  const open = state.days.find((d) => { const x = times(d.date); return x && now < x.orderUntil; });
  return (open || state.days.find((d) => d.date >= today) || state.days[0])?.date ?? null;
}

const active = (day) => (day?.orders || []).filter((o) => !DEAD.includes(o.order_state));

// Abholzeit und Fristen für einen Tag
function times(date) {
  const d = parseDate(date);
  const s = state.slots[d.getDay() || 7];
  if (!s || !state.cfg) return null;
  const at = (hms) => { const [h, m] = hms.split(":").map(Number); const x = new Date(d); x.setHours(h, m, 0, 0); return x; };
  const start = at(s.from), end = at(s.to);
  return {
    start, end,
    orderUntil: new Date(start - state.cfg.preorder_delta * 1000),
    cancelUntil: new Date(start - state.cfg.cancellation_cutoff * 1000),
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
  return out.filter((c) => c.de);
}

function dishName(raw) {
  const m = raw.match(/^(M\d+)\s+(.*)$/);
  if (m) return { no: m[1], name: m[2] };
  return { no: "", name: raw.replace(/^KNAPP\s*-\s*/i, "") };
}

// ---------- Darstellung ----------
function render() {
  renderWeeks();
  renderDay();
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
        const ordered = active(day).length > 0;
        const cls = [ordered && "ordered", t && now > t.end && "past"].filter(Boolean).join(" ");
        return el("button", {
          class: cls,
          "aria-pressed": String(day.date === state.current),
          "aria-label": longDate(d) + (ordered ? ", bestellt" : ""),
          onclick: () => { state.current = day.date; state.ask = null; render(); },
        }, el("span", { class: "wd" }, shortWd(d)), el("span", { class: "num" }, String(d.getDate())), el("span", { class: "mark" }));
      })));
  }));
}

async function renderDay() {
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
  const canCancel = !!t && now < t.cancelUntil && state.cfg?.allow_cancel !== false;

  title.textContent = longDate(parseDate(date));
  const pickup = t ? `Abholung ${clock(t.start).replace(" Uhr", "")} bis ${clock(t.end)}.` : "";
  info.replaceChildren();
  if (mine.length) {
    const names = mine.flatMap((o) => o.items.map((i) => i.name)).join(", ");
    info.append("Bestellt: ", el("strong", {}, names), ". ", pickup,
      canCancel ? ` Stornieren bis ${relDay(t.cancelUntil)}, ${clock(t.cancelUntil)}.` : "");
  } else if (!t) {
    info.append("An diesem Tag gibt es keine Abholung.");
  } else if (canOrder) {
    info.append(`Bestellen bis ${relDay(t.orderUntil)}, ${clock(t.orderUntil)}. `, pickup);
  } else {
    info.append(`Bestellschluss war um ${clock(t.orderUntil)}.`);
  }

  let items;
  if (!list.dataset.date || list.dataset.date !== date) list.replaceChildren(el("li", { class: "empty" }, "Wird geladen …"));
  list.dataset.date = date;
  try {
    items = await menu(date);
  } catch (x) {
    if (state.current !== date) return;
    list.replaceChildren(el("li", { class: "empty" }, x.message, " ",
      el("button", { onclick: () => renderDay() }, "Nochmal versuchen")));
    return;
  }
  if (state.current !== date) return;
  if (!items.length) { list.replaceChildren(el("li", { class: "empty" }, "Für diesen Tag gibt es noch kein Menü.")); return; }

  list.replaceChildren(...items.map((it) => dishRow(it, { date, mine, canOrder, canCancel })));
  state.stamp = null;
}

function dishRow(it, { date, mine, canOrder, canCancel }) {
  const { no, name } = dishName(it.name);
  const full = no ? `${no} ${name}` : name;
  const order = mine.find((o) => o.items.some((i) => i.article === it.id));
  const soldout = !order && it.amount_tracking && Number(it.available_amount) <= 0;
  const asking = state.ask && state.ask.id === it.id;
  const left = Number(it.available_amount);

  let act;
  if (order) {
    if (asking && state.ask.kind === "cancel") {
      act = el("div", { class: "act ask" },
        el("span", { class: "note" }, "Bestellung wirklich stornieren?"),
        el("button", { class: "alarm primary", disabled: state.busy, onclick: () => cancel(order, full) }, state.busy ? "Wird storniert …" : "Ja, stornieren"),
        el("button", { class: "quiet", disabled: state.busy, onclick: () => { state.ask = null; renderDay(); } }, "Behalten"));
    } else {
      act = el("div", { class: "act" },
        el("span", { class: "note" }, "Bestellt"),
        canCancel && el("button", { class: "alarm", disabled: state.busy, onclick: () => { state.ask = { id: it.id, kind: "cancel" }; renderDay(); } }, "Stornieren"));
    }
  } else if (soldout) {
    act = el("div", { class: "act" }, el("span", { class: "note" }, "Ausverkauft"));
  } else if (canOrder) {
    if (asking && state.ask.kind === "order") {
      const other = mine.flatMap((o) => o.items.map((i) => dishName(i.name).no || dishName(i.name).name));
      const q = other.length
        ? `Du hast schon ${other.join(", ")} bestellt. ${full} zusätzlich bestellen?`
        : `${euro.format(it.price)} werden vom Lohn abgezogen.`;
      act = el("div", { class: "act ask" },
        el("span", { class: "note" }, q),
        el("button", { class: "primary", disabled: state.busy, onclick: () => place(it, date, full) }, state.busy ? "Wird bestellt …" : "Ja, bestellen"),
        el("button", { class: "quiet", disabled: state.busy, onclick: () => { state.ask = null; renderDay(); } }, "Abbrechen"));
    } else {
      act = el("div", { class: "act" },
        el("span", { class: "note" }, it.amount_tracking && left <= 30 ? `Noch ${left} ${left === 1 ? "Portion" : "Portionen"}` : ""),
        el("button", { disabled: state.busy, onclick: () => { state.ask = { id: it.id, kind: "order" }; renderDay(); } }, "Bestellen"));
    }
  }

  const cs = courses(it.description || "");
  return el("li", { class: ["dish", !no && "nonum", order && "ticket", soldout && "soldout", order && state.stamp === it.id && "stamp"].filter(Boolean).join(" ") },
    no && el("div", { class: "no" }, no),
    el("div", {},
      el("h4", {}, el("span", {}, name), el("span", { class: "price" }, euro.format(it.price))),
      cs.length > 0 && el("ul", {}, cs.map((c) => el("li", {}, c.de,
        c.al && el("abbr", { title: "Allergene: " + [...c.al].map((k) => ALLERGENS[k] || k).join(", ") }, c.al)))),
      act));
}

// ---------- Aktionen ----------
async function place(it, date, name) {
  const t = times(date);
  if (!t || new Date() >= t.orderUntil) { toast("Der Bestellschluss für diesen Tag ist vorbei."); state.ask = null; return render(); }
  state.busy = true; renderDay();
  const now = new Date().toISOString();
  const u = state.user;
  try {
    await api("/user/orders/", {
      method: "POST",
      body: JSON.stringify({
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
      }),
    });
    state.stamp = it.id;
    toast(`Bestellt: ${name} für ${longDate(parseDate(date))}.`);
  } catch (x) {
    toast(x.message);
  }
  state.busy = false; state.ask = null;
  await refresh();
}

async function cancel(order, name) {
  state.busy = true; renderDay();
  try {
    await api(`/user/orders/${order.id}/cancel/`, { method: "PATCH", body: "{}" });
    toast(`Storniert: ${name}.`);
  } catch (x) {
    toast(x.message);
  }
  state.busy = false; state.ask = null;
  await refresh();
}

async function refresh() {
  try { await loadDays(); } catch (x) { toast(x.message); render(); }
}

// Allergen-Legende
$("#allergens").append(...Object.entries(ALLERGENS).flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));

// Beim Zurückkehren zur Seite neu laden (z. B. wenn der Plan für nächste Woche erscheint)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.user && !state.busy && Date.now() - state.loadedAt > 60_000) refresh();
});

if (state.token) start();
else $("#login").hidden = false;
