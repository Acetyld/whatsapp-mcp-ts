import { loadConfig } from "./config.ts";
import { startHttp } from "./http.ts";
import { Lease } from "./lease.ts";
import { makeLogger } from "./log.ts";
import { Runtime } from "./runtime.ts";
import { State } from "./state.ts";
import { Vault } from "./vault.ts";
import { WhatsApp } from "./wa.ts";

const cfg = loadConfig();
const log = makeLogger(cfg.logLevel);

process.umask(0o077);
if (cfg.akkoordAlleen && !cfg.akkoord) log.warn("AKKOORD_ALLEEN without AKKOORD_SLEUTEL: no message that needs approval can be sent");

// The lease and the health figures live in a small plain database, so they work while the vault is locked.
const state = State.open(cfg.dataDir);
const lease = new Lease(state);
await lease.acquire(90_000, (m) => log.warn(m));

// No vault.json: nothing is encrypted and everything works as before. A damaged one stops the server here.
const vault = Vault.load(cfg.dataDir);
const wa = new WhatsApp(cfg, log, state);
const runtime = new Runtime({ cfg, log, state, vault, wa });

let httpServer: import("node:http").Server | null = null;
let shuttingDown = false;
async function shutdown(code: number, reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ reason }, "shutting down");
  const force = setTimeout(() => process.exit(code), 10_000);
  force.unref();
  try {
    httpServer?.close();
    await wa.stop();
  } finally {
    lease.release();
    runtime.close();
    state.db.close();
    process.exit(code);
  }
}

lease.startBeat(() => {
  log.error("lease taken over by another process, stopping");
  void shutdown(1, "lease lost");
});

httpServer = startHttp(
  cfg,
  log,
  () => runtime.makeServer(),
  () => ({
    state: runtime.encrypted && !wa.started ? "vergrendeld" : wa.state,
    silentMinutes: wa.lastInboundAt ? Math.floor((Date.now() / 1000 - wa.lastInboundAt) / 60) : null,
    silenceAlarm:
      cfg.silenceAlarmMinutes > 0 &&
      wa.state === "verbonden" &&
      wa.lastInboundAt !== null &&
      Date.now() / 1000 - wa.lastInboundAt > cfg.silenceAlarmMinutes * 60,
    vault: runtime.status(),
  }),
  runtime,
  runtime.groep && { token: runtime.groep.g.token, makeServer: () => runtime.groep!.makeServer() },
);

process.on("SIGTERM", () => void shutdown(0, "SIGTERM"));
process.on("SIGINT", () => void shutdown(0, "SIGINT"));
process.on("unhandledRejection", (err) => {
  log.error({ err: (err as Error)?.message }, "unhandled rejection");
});
process.on("uncaughtException", (err) => {
  log.error({ err: err.message }, "uncaught exception");
  void shutdown(1, "uncaught exception");
});

await runtime.start();
