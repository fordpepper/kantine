// Tiny CORS proxy: lets the Kantine page (GitHub Pages) talk to api.bessa.app,
// which only allows browser requests from web.bessa.app.
// Nothing is logged or stored here; requests are forwarded as-is.

const API = "https://api.bessa.app";
const ALLOWED = [/^https:\/\/fordpepper\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, content-type, accept-language",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export default {
  async fetch(req) {
    const origin = req.headers.get("Origin") || "";
    if (!ALLOWED.some((r) => r.test(origin))) return new Response("forbidden", { status: 403 });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });

    const url = new URL(req.url);
    if (!url.pathname.startsWith("/v1/")) return new Response("not found", { status: 404, headers: cors(origin) });

    const headers = new Headers();
    for (const h of ["authorization", "content-type", "accept-language"]) {
      const v = req.headers.get(h);
      if (v) headers.set(h, v);
    }
    headers.set("Accept", "application/json");

    const res = await fetch(API + url.pathname + url.search, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : await req.arrayBuffer(),
    });
    const out = new Headers(cors(origin));
    out.set("Content-Type", res.headers.get("Content-Type") || "application/json");
    return new Response(res.body, { status: res.status, headers: out });
  },
};
