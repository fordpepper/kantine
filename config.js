// URL of the Cloudflare Worker in worker/ (forwards to api.bessa.app).
window.KANTINE = {
  proxy: "https://kantine-proxy.kindhearted-shark.workers.dev",
  // Worker in watcher/ (orders sold-out dishes from the waitlist while the app is closed)
  watcher: "https://kantine-warteliste.glitter-dugout.workers.dev",
  venue: 591,          // KNAPP Kantine
  prefix: "knapp",     // login is "<prefix>-<Personalnummer>@bessa.app"
};
