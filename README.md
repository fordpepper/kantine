# Kantine

A cleaner, unofficial front end for preordering at the KNAPP canteen on Bessa.
Static page (GitHub Pages) + a tiny Cloudflare Worker in `worker/` that forwards
requests to `api.bessa.app` (which only allows browser requests from web.bessa.app).

Fonts: Big Shoulders Display and Schibsted Grotesk (SIL OFL 1.1), self-hosted in `fonts/` (subset to Latin, fixed weights, to keep downloads small).

Deploy the worker: `cd worker && npx wrangler deploy`, then put its URL in `config.js`.
