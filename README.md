# Kantine

A cleaner, unofficial front end for preordering at the KNAPP canteen on Bessa.
Static page (GitHub Pages) + a tiny Cloudflare Worker in `worker/` that forwards
requests to `api.bessa.app` (which only allows browser requests from web.bessa.app).

Fonts: Big Shoulders Display and Schibsted Grotesk (SIL OFL 1.1), self-hosted in `fonts/` (subset to Latin, fixed weights, to keep downloads small).

Deploy the worker: `cd worker && npx wrangler deploy`, then put its URL in `config.js`.

Waitlist (optional): `watcher/` is a second Worker with a Durable Object that orders
sold-out dishes once a portion frees up, also while the app is closed. It stores the
user's Bessa token until the wish is done. Deploy with `cd watcher && npx wrangler deploy`
and set `watcher` in `config.js` (leave it out to hide the server option).
