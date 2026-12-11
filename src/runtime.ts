/**
 * What is open and what is locked. Without a vault (or with one in practice mode) the messages
 * database is open from start to stop, as it always was. With an active vault the server starts
 * locked: no login, no database. An unlock brings the keys; the login then stays for as long as the
 * process runs (WhatsApp needs it to stay connected), the messages database and the media close again
 * when the window ends. While closed, what comes in goes to the sealed inbox.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Approvals } from "./approvals.ts";
import type { Config } from "./config.ts";
import { openDb, type DB } from "./db.ts";
import { Inbox } from "./inbox.ts";
import type { Logger } from "./log.ts";
import { MediaStore } from "./media.ts";
import { Queries } from "./queries.ts";
import type { State } from "./state.ts";
import { Store } from "./store.ts";
import { buildServer } from "./tools.ts";
import { Uploads } from "./uploads.ts";
import { VaultError, wipe, type Challenge, type Vault, type VaultKeys } from "./vault.ts";
import type { WhatsApp } from "./wa.ts";

export const LOCKED_TEXT =
  "De WhatsApp-kluis is vergrendeld: de berichten zijn versleuteld en gaan pas open na goedkeuring in de Dion-app op Dions telefoon. Niets is uitgevoerd. Vraag Dion om goed te keuren en probeer het daarna opnieuw.";

export type Session = {
  db: DB;
  store: Store;
  approvals: Approvals;
  queries: Queries;
  media: MediaStore;
  uploads: Uploads;
  mediaKey: Buffer | null;
  timers: NodeJS.Timeout[];
  /** Missing files are fetched once per session, at the first moment WhatsApp is connected. */
  backfilled: boolean;
};

export type VaultStatus = {
  /** geen: no vault, nothing encrypted. proef: practice, nothing encrypted yet. actief: encrypted. */
  vault: "geen" | "proef" | "actief";
  open: boolean;
  /** Unix ms until which the messages are open; null when closed or when there is no window. */
  until: number | null;
  /** Whether the WhatsApp login is unlocked (it stays so until the process stops). */
  login: boolean;
  /** Events waiting in the sealed inbox. */
  wachtend: number;
  /** When a practice unlock last succeeded (unix ms), in practice mode. */
  proef_ok: number | null;
};

/** Stands in for the database-backed parts while locked: tools can be listed, every call says "locked". */
function lockedDeps<T extends object>(): { deps: T; arm: () => void } {
  let armed = false;
  const make = (): unknown =>
    new Proxy(function () {}, {
      get: (_t, key) => {
        if (key === "then") return undefined;
        if (armed) throw new VaultError(LOCKED_TEXT);
        return make();
      },
      apply: () => {
        throw new VaultError(LOCKED_TEXT);
      },
      construct: () => {
        throw new VaultError(LOCKED_TEXT);
      },
    });
  return { deps: make() as T, arm: () => (armed = true) };
}

export class Runtime {
  readonly cfg: Config;
  readonly log: Logger;
  readonly state: State;
  readonly vault: Vault | null;
  readonly wa: WhatsApp;
  readonly inbox: Inbox | null;
  session: Session | null = null;
  private until: number | null = null;
  private lockTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private opening = false;

  constructor(opts: { cfg: Config; log: Logger; state: State; vault: Vault | null; wa: WhatsApp }) {
    this.cfg = opts.cfg;
    this.log = opts.log;
    this.state = opts.state;
    this.vault = opts.vault;
    this.wa = opts.wa;
    this.inbox = this.encrypted ? new Inbox(opts.cfg.dataDir, opts.vault!.inboxPublic) : null;
    // Each time WhatsApp connects: fetch the files that are still missing (also after an unlock).
    this.wa.onOpen = () => this.backfill();
  }

  get encrypted(): boolean {
    return this.vault?.mode === "actief";
  }

  /** Starts the server. Encrypted: stays locked and waits for an unlock. Otherwise: as before. */
  async start(): Promise<void> {
    if (this.encrypted) {
      this.wa.authKey = null;
      this.wa.sink = (event, arg, at) => this.inbox!.append(event, arg, at);
      this.pruneInbox();
      this.pruneTimer = setInterval(() => this.pruneInbox(), 6 * 3600 * 1000);
      this.pruneTimer.unref();
      this.log.info("vault active: locked until the phone approves");
      return;
    }
    this.openSession(null);
    await this.wa.start();
  }

  private pruneInbox(): void {
    try {
      const n = this.inbox?.prune(this.cfg.retentionDays) ?? 0;
      if (n) this.log.info({ events: n }, "sealed inbox pruned");
    } catch (err) {
      this.log.error({ err: (err as Error).message }, "sealed inbox prune failed");
    }
  }

  private backfill(): void {
    const s = this.session;
    if (!s || s.backfilled) return;
    s.backfilled = true;
    try {
      const n = s.media.backfill();
      if (n) this.log.info({ queued: n }, "media backfill");
    } catch (err) {
      this.log.error({ err: (err as Error).message }, "media backfill failed");
    }
  }

  private openSession(keys: { db: Buffer; media: Buffer } | null): Session {
    const db = openDb(this.cfg.dataDir, keys?.db ?? null);
    const store = new Store(db);
    const approvals = new Approvals(store, { ttlMinutes: this.cfg.approvalTtlMinutes, maxPerHour: this.cfg.sendMaxPerHour });
    // Proposals from before the restart or the last lock: their yes cannot come any more.
    approvals.expireAllOnStart();
    const mediaKey = keys?.media ?? null;
    const media = new MediaStore(this.cfg, store, this.log, { key: mediaKey });
    const uploads = new Uploads({ url: this.cfg.uploadsUrl, token: this.cfg.uploadsToken, dataDir: this.cfg.dataDir, key: mediaKey });
    uploads.sweep(approvals.filesInUse());
    media.setReupload((m) => this.wa.reupload(m));
    const session: Session = { db, store, approvals, queries: new Queries(store), media, uploads, mediaKey, timers: [], backfilled: false };
    const prune = () => {
      try {
        const r = store.prune(this.cfg.retentionDays);
        if (r.messages || r.reactions || r.proposals) this.log.info(r, "retention prune");
        const m = media.prune();
        if (m.files) this.log.info(m, "media prune");
      } catch (err) {
        this.log.error({ err: (err as Error).message }, "retention prune failed");
      }
    };
    prune();
    session.timers.push(setInterval(prune, 6 * 3600 * 1000));
    // Voice messages whose transcription did not happen yet (restart, lock, endpoint down): try again.
    media.retryPending();
    session.timers.push(setInterval(() => media.retryPending(), 10 * 60 * 1000));
    for (const t of session.timers) t.unref();
    this.session = session;
    this.wa.attach(store, media);
    return session;
  }

  status(): VaultStatus {
    const mode = this.vault?.mode ?? "geen";
    const proef = this.state.getMeta("proef_ok_at");
    return {
      vault: mode,
      open: this.session !== null,
      until: this.encrypted && this.session ? this.until : null,
      login: !this.encrypted || this.wa.authKey instanceof Buffer,
      wachtend: this.inbox?.count() ?? 0,
      proef_ok: mode === "proef" && proef ? Number(proef) : null,
    };
  }

  challenge(holder: "phone" | "recovery" = "phone"): Challenge {
    if (!this.vault) throw new VaultError("deze server heeft geen kluis");
    return this.vault.challenge(holder);
  }

  /**
   * The key holder's answer. In practice mode it is only checked. Otherwise the vault opens for the
   * window; an answer while it is already open starts the window anew.
   */
  async unlock(cid: string, reply: unknown): Promise<VaultStatus> {
    if (!this.vault) throw new VaultError("deze server heeft geen kluis");
    const master = this.vault.accept(cid, reply);
    if (!this.encrypted) {
      wipe(master);
      this.state.setMeta("proef_ok_at", String(Date.now()));
      this.log.info("vault practice unlock succeeded");
      return this.status();
    }
    let keys: VaultKeys;
    try {
      keys = this.vault.keys(master);
    } finally {
      wipe(master);
    }
    await this.openWith(keys);
    return this.status();
  }

  private async openWith(keys: VaultKeys): Promise<void> {
    if (this.opening) {
      wipe(keys.db, keys.auth, keys.media);
      throw new VaultError("de kluis wordt al geopend");
    }
    this.opening = true;
    try {
      if (this.wa.authKey instanceof Buffer) wipe(keys.auth);
      else this.wa.authKey = keys.auth;
      if (!this.session) {
        try {
          this.openSession({ db: keys.db, media: keys.media });
        } finally {
          // SQLite holds its own copy from here on.
          wipe(keys.db);
        }
        this.replay(keys);
      } else {
        wipe(keys.db, keys.media);
      }
      this.arm();
      this.log.info({ hours: this.cfg.vaultHours }, "vault opened");
      if (!this.wa.started) {
        // Resolves only once WhatsApp is connected: do not make the unlock wait for it.
        void this.wa.start().catch((err: Error) => this.log.error({ err: err.message }, "could not start WhatsApp after the unlock"));
      } else if (this.wa.state === "verbonden") {
        this.backfill();
      }
    } finally {
      this.opening = false;
    }
  }

  /** What came in while locked, in order. Runs before anything else can interleave (all synchronous). */
  private replay(keys: VaultKeys): void {
    const inbox = this.inbox!;
    const { events, unreadable } = inbox.read(keys.inbox);
    let failed = 0;
    for (const ev of events) {
      try {
        this.wa.replay(ev.event, ev.arg, ev.at);
      } catch {
        failed++;
      }
    }
    // Only now: a crash before this line leaves the inbox whole, and reading it twice stores nothing twice.
    inbox.clear();
    if (events.length || unreadable) this.log.info({ events: events.length, unreadable, failed }, "sealed inbox read in");
  }

  private arm(): void {
    this.until = Date.now() + this.cfg.vaultHours * 3600_000;
    if (this.lockTimer) clearTimeout(this.lockTimer);
    this.lockTimer = setTimeout(() => this.lock("window ended"), this.cfg.vaultHours * 3600_000);
    this.lockTimer.unref();
  }

  /** Closes the messages database and forgets its keys. The WhatsApp connection stays. */
  lock(reason = "asked"): boolean {
    if (!this.encrypted || !this.session) return false;
    const s = this.session;
    this.session = null;
    this.until = null;
    if (this.lockTimer) clearTimeout(this.lockTimer);
    this.lockTimer = null;
    this.wa.detach();
    s.media.stop();
    for (const t of s.timers) clearInterval(t);
    try {
      // A yes for these can no longer arrive, and their files must not lie around.
      s.approvals.expireAllOnStart();
      s.uploads.sweep(new Set());
    } catch (err) {
      this.log.error({ err: (err as Error).message }, "could not lapse proposals at lock");
    }
    try {
      s.db.close();
    } catch (err) {
      this.log.error({ err: (err as Error).message }, "could not close the database at lock");
    }
    wipe(s.mediaKey);
    this.log.info({ reason }, "vault locked");
    return true;
  }

  /** One MCP server per request. Locked: the same tools, every call answers that the vault is locked. */
  makeServer(): McpServer {
    const s = this.session;
    if (s) {
      return buildServer({ cfg: this.cfg, wa: this.wa, queries: s.queries, approvals: s.approvals, media: s.media, uploads: s.uploads, log: this.log });
    }
    const q = lockedDeps<Queries>();
    const a = lockedDeps<Approvals>();
    const m = lockedDeps<MediaStore>();
    const u = lockedDeps<Uploads>();
    const w = lockedDeps<WhatsApp>();
    const server = buildServer({ cfg: this.cfg, wa: w.deps, queries: q.deps, approvals: a.deps, media: m.deps, uploads: u.deps, log: this.log });
    for (const x of [q, a, m, u, w]) x.arm();
    return server;
  }

  /** For shutdown. */
  close(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.lockTimer) clearTimeout(this.lockTimer);
    const s = this.session;
    this.session = null;
    if (!s) return;
    this.wa.detach();
    s.media.stop();
    for (const t of s.timers) clearInterval(t);
    try {
      s.db.close();
    } catch {
      /* closing anyway */
    }
    wipe(s.mediaKey);
  }
}
