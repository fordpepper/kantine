# Kantine

A cleaner, unofficial front end for preordering at the KNAPP canteen on Bessa.
Static page (GitHub Pages) + a tiny Cloudflare Worker in `worker/` that forwards
requests to `api.bessa.app` (which only allows browser requests from web.bessa.app).

Deploy the worker: `cd worker && npx wrangler deploy`, then put its URL in `config.js`.
