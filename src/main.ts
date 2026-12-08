import { Approvals } from "./approvals.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { startHttp } from "./http.ts";
import { Lease } from "./lease.ts";
import { makeLogger } from "./log.ts";
import { MediaStore } from "./media.ts";
import { Queries } from "./queries.ts";
import { Store } from "./store.ts";
import { buildServer } from "./tools.ts";
import { Uploads } from "./uploads.ts";
import { WhatsApp } from "./wa.ts";

const cfg = loadConfig();
const log = makeLogger(cfg.logLevel);

process.umask(0o077);

const db = openDb(cfg.dataDir);
const store = new Store(db);
const lease = new Lease(store);
await lease.acquire(90_000, (m) => log.warn(m));

const approvals = new Approvals(store, { ttlMinutes: cfg.approvalTtlMinutes, maxPerHour: cfg.sendMaxPerHour });
approvals.expireAllOnStart();
const queries = new Queries(store);
const media = new MediaStore(cfg, store, log);
const uploads = new Uploads({ url: cfg.uploadsUrl, token: cfg.uploadsToken, dataDir: cfg.dataDir });
// Files of proposals that lapsed on the restart above.
uploads.sweep(approvals.filesInUse());
const wa = new WhatsApp(cfg, store, log);
wa.media = media;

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
    db.close();
    process.exit(code);
  }
}

lease.startBeat(() => {
  log.error("lease taken over by another process, stopping");
  void shutdown(1, "lease lost");
});

function prune(): void {
  try {
    const r = store.prune(cfg.retentionDays);
    if (r.messages || r.reactions || r.proposals) log.info(r, "retention prune");
    const m = media.prune();
    if (m.files) log.info(m, "media prune");
  } catch (err) {
    log.error({ err: (err as Error).message }, "retention prune failed");
  }
}
prune();
setInterval(prune, 6 * 3600 * 1000).unref();
// Voice messages whose transcription did not happen yet (restart, endpoint down): try again.
media.retryPending();
// Files that never came in (before media was on, the server was down, or the link had expired):
// fetch them once the connection is open, so an expired link can be asked again from the phone.
media.setReupload((m) => wa.reupload(m));
let backfilled = false;
wa.onOpen = () => {
  if (backfilled) return;
  backfilled = true;
  const n = media.backfill();
  if (n) log.info({ queued: n }, "media backfill");
};
setInterval(() => media.retryPending(), 10 * 60 * 1000).unref();

httpServer = startHttp(
  cfg,
  log,
  () => buildServer({ cfg, wa, queries, approvals, media, uploads, log }),
  () => ({
    state: wa.state,
    silentMinutes: wa.lastInboundAt ? Math.floor((Date.now() / 1000 - wa.lastInboundAt) / 60) : null,
    silenceAlarm:
      cfg.silenceAlarmMinutes > 0 &&
      wa.state === "verbonden" &&
      wa.lastInboundAt !== null &&
      Date.now() / 1000 - wa.lastInboundAt > cfg.silenceAlarmMinutes * 60,
  }),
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

await wa.start();
