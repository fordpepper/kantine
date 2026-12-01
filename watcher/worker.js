// Warteliste: bestellt ein ausverkauftes Menü, sobald wieder eine Portion frei ist.
// Die Kantine-Seite meldet hier Wünsche an (mit dem Bessa-Token des Nutzers).
// Ein Durable Object prüft alle 30 Sekunden bei Bessa nach und bestellt, solange
// es offene Wünsche gibt. Erledigte Wünsche holt die Seite ab und löscht sie;
// der Token wird gelöscht, sobald ein Wunsch nicht mehr wartet.

const API = "https://api.bessa.app/v1";
const VENUE = 591, CANTEEN = 7;
const DEAD = [2, 3, 6, 7, 9];
const KEEP = 3 * 864e5;            // erledigte Wünsche höchstens 3 Tage aufheben
const MAX_TRIES = 5;
const EVERY = 30e3;
import { DurableObject } from "cloudflare:workers";

const ALLOWED = [/^https:\/\/fordpepper\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

const cors = (origin) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Max-Age": "86400",
  Vary: "Origin",
});

async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function bessa(token, path, opts = {}) {
  let res;
  try {
    res = await fetch(API + path, {
      ...opts,
      headers: { Authorization: "Token " + token, Accept: "application/json", "Accept-Language": "de", "Content-Type": "application/json" },
    });
  } catch {
    return { ok: false, status: 0, data: null };
  }
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}
async function all(token, path) {
  let out = [], next = path;
  while (next) {
    const r = await bessa(token, next);
    if (!r.ok) return r;
    out = out.concat(r.data.results || []);
    next = r.data.next ? r.data.next.replace(/^https?:\/\/[^/]+\/v1/, "") : null;
  }
  return { ok: true, data: out };
}
const errText = (d) => (d && (typeof d.detail === "string" ? d.detail : Object.values(d).flat().find((x) => typeof x === "string"))) || "";

const public_ = ({ token, hash, body, ...w }) => w;

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    if (!ALLOWED.some((r) => r.test(origin))) return new Response("forbidden", { status: 403 });
    const h = cors(origin);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    const res = await env.LIST.get(env.LIST.idFromName("main")).fetch(req);
    const out = new Headers(res.headers);
    for (const [k, v] of Object.entries(h)) out.set(k, v);
    return new Response(res.body, { status: res.status, headers: out });
  },
};

export class Warteliste extends DurableObject {
  async list() { return (await this.ctx.storage.get("w")) || []; }
  async save(ws) { await this.ctx.storage.put("w", ws); }

  async fetch(req) {
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
    const token = (req.headers.get("Authorization") || "").replace(/^Token\s+/, "");
    if (!token) return json({ detail: "Nicht angemeldet." }, 401);
    const hash = await sha(token);
    const url = new URL(req.url);
    const ws = await this.list();

    if (req.method === "GET" && url.pathname === "/watch") return json(ws.filter((w) => w.hash === hash).map(public_));

    if (req.method === "POST" && url.pathname === "/watch") {
      const b = await req.json().catch(() => null);
      if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.date) || !Number.isInteger(b.article) || !(b.until > Date.now()) || !b.body?.items)
        return json({ detail: "Ungültiger Wunsch." }, 400);
      const dup = ws.find((w) => w.hash === hash && w.date === b.date && w.article === b.article && w.status === "waiting");
      if (dup) return json(public_(dup));
      const me = await bessa(token, "/auth/user/");
      if (!me.ok) return json({ detail: "Bessa kennt diese Anmeldung nicht." }, 401);
      const w = { id: crypto.randomUUID(), hash, token, date: b.date, article: b.article, name: String(b.name || "").slice(0, 200), until: b.until, body: b.body, status: "waiting", tries: 0, at: Date.now() };
      await this.save([...(await this.list()), w]);
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 1000);
      return json(public_(w), 201);
    }

    const m = url.pathname.match(/^\/watch\/([\w-]+)$/);
    if (req.method === "DELETE" && m) {
      await this.save((await this.list()).filter((w) => !(w.id === m[1] && w.hash === hash)));
      return new Response(null, { status: 204 });
    }
    return json({ detail: "Nicht gefunden." }, 404);
  }

  async alarm() {
    const now = Date.now();
    const menus = new Map();      // pro Anmeldung und Tag nur einmal laden
    const done = new Map();       // id -> geänderter Wunsch
    const finish = (w, status, msg = "") => done.set(w.id, { ...w, status, msg, token: "", body: null, at: Date.now() });

    for (const w of await this.list()) {
      if (w.status !== "waiting") continue;
      if (now >= w.until) { finish(w, "expired"); continue; }

      const key = w.hash + w.date;
      if (!menus.has(key)) menus.set(key, await all(w.token, `/venues/${VENUE}/menu/${CANTEEN}/${w.date}/`));
      const menu = menus.get(key);
      if (!menu.ok) { if (menu.status === 401) finish(w, "failed", "Abgemeldet."); continue; }
      const it = menu.data.flatMap((c) => c.items || []).find((i) => i.id === w.article);
      if (!it) { finish(w, "failed", "Das Menü gibt es nicht mehr."); continue; }
      if (it.amount_tracking && Number(it.available_amount) <= 0) continue;

      // Schon bestellt (von Hand oder bei einem früheren Versuch)? Dann nicht doppelt.
      const days = await all(w.token, `/venues/${VENUE}/menu/dates/`);
      if (!days.ok) continue;
      const day = days.data.find((d) => d.date === w.date);
      if ((day?.orders || []).some((o) => !DEAD.includes(o.order_state) && o.items.some((i) => i.article === w.article))) { finish(w, "ordered"); continue; }

      const stamp = new Date().toISOString();
      const body = { ...w.body, uuid: crypto.randomUUID(), created: stamp, updated: stamp,
        items: w.body.items.map((i) => ({ ...i, uuid: crypto.randomUUID() })) };
      const r = await bessa(w.token, "/user/orders/", { method: "POST", body: JSON.stringify(body) });
      if (r.ok) finish(w, "ordered");
      else if (r.status === 401) finish(w, "failed", "Abgemeldet.");
      else if (w.tries + 1 >= MAX_TRIES) finish(w, "failed", errText(r.data) || `Fehler ${r.status}`);
      else done.set(w.id, { ...w, tries: w.tries + 1 });
    }

    // Neu laden, damit inzwischen angemeldete oder gelöschte Wünsche nicht verloren gehen
    const ws = (await this.list())
      .map((w) => done.get(w.id) || w)
      .filter((w) => w.status === "waiting" || now - w.at < KEEP);
    await this.save(ws);
    if (ws.some((w) => w.status === "waiting")) await this.ctx.storage.setAlarm(Date.now() + EVERY);
  }
}
