const C = window.KANTINE;
const API = C.proxy.replace(/\/$/, "") + "/v1";
const CANTEEN = 7;
const DEAD = [2, 3, 6, 7, 9]; // payment cancelled/failed, expired, rejected, cancelled

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

let token = localStorage.getItem("kantine.token");
let user = null;
let days = [];       // [{date:"2026-12-01", orders:[...]}]
let slots = {};      // isoWeekday -> "11:00:00"
let cfg = null;      // canteen order config
let current = null;  // selected date string

async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json", "Accept-Language": "de" };
  if (token) headers.Authorization = "Token " + token;
  const res = await fetch(API + path, { ...opts, headers });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && token) { logout(); throw new Error("Sitzung abgelaufen"); }
  if (!res.ok) throw new Error(errText(data) || "Fehler " + res.status);
  return data;
}
function errText(d) {
  if (!d) return "";
  if (typeof d === "string") return d;
  if (d.detail) return d.detail;
  const v = Object.values(d).flat()[0];
  return typeof v === "string" ? v : JSON.stringify(d);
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

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3500);
}

// ---------- login ----------
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector("button"), err = $("#login-error");
  err.hidden = true; btn.disabled = true;
  try {
    const email = `${C.prefix}-${f.code.value.trim()}@bessa.app`;
    const d = await api("/auth/login/", { method: "POST", body: JSON.stringify({ email, password: f.password.value }) });
    token = d.key;
    localStorage.setItem("kantine.token", token);
    f.password.value = "";
    await start();
  } catch (x) {
    err.textContent = /credentials/i.test(x.message) ? "Personalnummer oder Passwort falsch." : x.message;
    err.hidden = false;
  } finally { btn.disabled = false; }
});

$("#logout").addEventListener("click", async () => {
  try { await api("/auth/logout/", { method: "POST", body: "{}" }); } catch {}
  logout();
});
function logout() {
  token = null; user = null;
  localStorage.removeItem("kantine.token");
  $("#main").hidden = true; $("#login").hidden = false;
}

// ---------- data ----------
async function start() {
  $("#login").hidden = true; $("#main").hidden = false;
  const [u, s, conf] = await Promise.all([
    api("/auth/user/"),
    all(`/venues/${C.venue}/menu/order/slots/?order_type=${CANTEEN}`),
    api(`/venues/${C.venue}/config/`),
  ]);
  user = u;
  $("#hello").textContent = `Mahlzeit, ${u.first_name}`;
  slots = {};
  for (const x of s) if (!slots[x.weekday] || x.from_hour < slots[x.weekday].from) slots[x.weekday] = { from: x.from_hour, to: x.to_hour };
  cfg = conf.configurations.find((c) => c.type === CANTEEN) || { preorder_delta: 3600, cancellation_cutoff: 3600 };
  await loadDays();
}

async function loadDays() {
  days = await all(`/venues/${C.venue}/menu/dates/`);
  days.sort((a, b) => a.date.localeCompare(b.date));
  if (!days.some((d) => d.date === current)) current = days[0]?.date;
  renderDays();
  await showDay(current);
}

// Pickup slot start for a date (local time), e.g. 11:00
function slotFor(date) {
  const d = new Date(date + "T00:00:00");
  const s = slots[d.getDay() || 7];
  if (!s) return null;
  const [h, m] = s.from.split(":").map(Number);
  d.setHours(h, m, 0, 0);
  return { start: d, from: s.from.slice(0, 5), to: s.to.slice(0, 5) };
}
const hm = (d) => d.toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" });
const active = (day) => (day?.orders || []).filter((o) => !DEAD.includes(o.order_state));

// ---------- render ----------
function renderDays() {
  const nav = $("#days");
  nav.replaceChildren();
  for (const day of days) {
    const d = new Date(day.date + "T00:00:00");
    const b = el("button");
    b.append(el("span", "wd", d.toLocaleDateString("de-AT", { weekday: "short" }).replace(".", "")),
             el("span", "d", d.getDate()), el("span", "dot"));
    b.classList.toggle("on", day.date === current);
    b.classList.toggle("has", active(day).length > 0);
    b.onclick = () => { current = day.date; renderDays(); showDay(day.date); };
    nav.append(b);
  }
}

// "Suppe / Soup(GLM) Haupt / Main(AC) ..." -> [{de, en, al}]
function courses(text) {
  const out = [];
  const re = /\(([A-Z]+)(?:\)|(?=\s|$))/g; // "(GLM)" or unclosed "(GLM "; not "(Spinat"
  let last = 0, m;
  const push = (chunk, al) => {
    chunk = chunk.trim();
    if (!chunk) return;
    const i = chunk.indexOf(" / ");
    out.push({ de: i < 0 ? chunk : chunk.slice(0, i), en: i < 0 ? "" : chunk.slice(i + 3), al });
  };
  while ((m = re.exec(text))) { push(text.slice(last, m.index), m[1]); last = re.lastIndex; }
  push(text.slice(last), "");
  return out;
}

async function showDay(date) {
  const list = $("#dishes"), status = $("#status");
  list.replaceChildren(el("li", "empty", "Lädt…"));
  status.textContent = "";
  if (!date) { list.replaceChildren(el("li", "empty", "Keine Menüs verfügbar.")); return; }

  let items = [];
  try {
    const cats = await all(`/venues/${C.venue}/menu/${CANTEEN}/${date}/`);
    items = cats.flatMap((c) => c.items || []);
  } catch (x) { list.replaceChildren(el("li", "empty", x.message)); return; }
  if (date !== current) return;

  const day = days.find((d) => d.date === date);
  const mine = active(day);
  const slot = slotFor(date);
  const now = new Date();
  const orderUntil = slot && new Date(slot.start - cfg.preorder_delta * 1000);
  const cancelUntil = slot && new Date(slot.start - cfg.cancellation_cutoff * 1000);
  const canOrder = orderUntil && now < orderUntil;
  const canCancel = cancelUntil && now < cancelUntil && cfg.allow_cancel !== false;

  status.replaceChildren();
  if (mine.length) {
    status.append("Bestellt: ", el("b", null, mine.flatMap((o) => o.items.map((i) => i.name)).join(", ")));
    if (slot) status.append(` · Abholung ${slot.from}–${slot.to}`);
  } else if (canOrder) {
    status.append(`Bestellen bis ${orderUntil.toLocaleDateString("de-AT", { weekday: "long" })}, ${hm(orderUntil)}`);
  } else {
    status.append("Bestellschluss vorbei.");
  }

  list.replaceChildren();
  if (!items.length) list.append(el("li", "empty", "Kein Menü für diesen Tag."));
  for (const it of items) {
    const order = mine.find((o) => o.items.some((i) => i.article === it.id));
    const out = it.amount_tracking && Number(it.available_amount) <= 0;
    const li = el("li", "dish" + (order ? " mine" : "") + (out && !order ? " out" : ""));
    const [, code, name] = it.name.match(/^(M\d+)\s+(.*)$/) || [, "", it.name];

    const top = el("div", "top");
    if (code) top.append(el("span", "code", code));
    top.append(el("h2", null, name), el("span", "price", "€ " + Number(it.price).toFixed(2).replace(".", ",")));

    const ul = el("ul", "courses");
    for (const c of courses(it.description || "")) {
      const l = el("li", null, c.de);
      if (c.al) l.append(el("span", "al", c.al));
      if (c.en) l.append(el("span", "en", c.en));
      ul.append(l);
    }

    const foot = el("div", "foot");
    foot.append(el("span", "left", order ? "Deine Bestellung" : out ? "Ausverkauft" : it.amount_tracking ? `noch ${it.available_amount}` : ""));
    if (order) {
      if (canCancel) {
        const b = el("button", "danger", "Stornieren");
        b.onclick = () => cancel(order, name, b);
        foot.append(b);
      }
    } else {
      const b = el("button", null, "Bestellen");
      b.disabled = !canOrder || out;
      b.onclick = () => place(it, date, slot, b);
      foot.append(b);
    }

    li.append(top);
    if (ul.children.length) li.append(ul);
    li.append(foot);
    list.append(li);
  }
}

// ---------- actions ----------
async function place(it, date, slot, btn) {
  const d = new Date(date + "T00:00:00");
  const when = d.toLocaleDateString("de-AT", { weekday: "long", day: "numeric", month: "long" });
  if (!confirm(`${it.name} für ${when} bestellen?\n€ ${Number(it.price).toFixed(2)} über Lohnverrechnung.`)) return;
  btn.disabled = true;
  const now = new Date().toISOString();
  const body = {
    uuid: crypto.randomUUID(), created: now, updated: now,
    order_type: CANTEEN,
    items: [{
      article: it.id, course_group: null, modifiers: [], uuid: crypto.randomUUID(),
      name: it.name, description: it.description, price: String(it.price),
      amount: 1, vat: String(it.vat), comment: "",
    }],
    table: null, total: Number(it.price), tip: 0, currency: "EUR", venue: C.venue,
    states: [], order_state: 1, date: slot.start.toISOString(), payment_method: "payroll",
    customer: { first_name: user.first_name, last_name: user.last_name, email: user.email, newsletter: false },
    preorder: false, delivery_fee: 0, cash_box_table_name: null, take_away: false,
  };
  try {
    await api("/user/orders/", { method: "POST", body: JSON.stringify(body) });
    toast("Bestellt ✓");
    await loadDays();
  } catch (x) { toast(x.message); btn.disabled = false; }
}

async function cancel(order, name, btn) {
  if (!confirm(`${name} stornieren?`)) return;
  btn.disabled = true;
  try {
    await api(`/user/orders/${order.id}/cancel/`, { method: "PATCH", body: "{}" });
    toast("Storniert");
    await loadDays();
  } catch (x) { toast(x.message); btn.disabled = false; }
}

// ---------- boot ----------
if (token) start().catch((x) => { toast(x.message); if (!token) logout(); });
else $("#login").hidden = false;
