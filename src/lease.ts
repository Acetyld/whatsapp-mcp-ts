import { randomUUID } from "node:crypto";
import type { DB } from "./db.ts";

const STALE_MS = 45_000;
const BEAT_MS = 15_000;

type LeaseValue = { token: string; at: number };

/**
 * One process per WhatsApp login: two connections with the same keys kick each other off
 * (stream conflict 440) and can corrupt the Signal sessions. A PID file does not survive a
 * container restart (the new process is PID 1 again), so the lease is a heartbeat row in the
 * database: it is free once nobody renewed it for 45 s.
 */
/** Anything with a meta table: the state database in the server, the messages store in older tests. */
export type LeaseStore = { db: DB; getMeta(key: string): string | null; setMeta(key: string, value: string): void };

export class Lease {
  readonly store: LeaseStore;
  readonly token = randomUUID();
  private timer: NodeJS.Timeout | null = null;

  constructor(store: LeaseStore) {
    this.store = store;
  }

  private read(): LeaseValue | null {
    const raw = this.store.getMeta("lease");
    if (!raw) return null;
    try {
      return JSON.parse(raw) as LeaseValue;
    } catch {
      return null;
    }
  }

  /** Take the lease if it is free or stale. Returns the age of the other holder's beat otherwise. */
  tryAcquire(nowMs = Date.now()): { ok: true } | { ok: false; heldForMs: number } {
    const db = this.store.db;
    const result = db.transaction(() => {
      const cur = this.read();
      if (cur && cur.token !== this.token && nowMs - cur.at < STALE_MS) {
        return { ok: false as const, heldForMs: nowMs - cur.at };
      }
      this.store.setMeta("lease", JSON.stringify({ token: this.token, at: nowMs }));
      return { ok: true as const };
    }).immediate();
    return result;
  }

  async acquire(waitMs: number, log: (msg: string) => void): Promise<void> {
    const until = Date.now() + waitMs;
    for (;;) {
      const r = this.tryAcquire();
      if (r.ok) break;
      if (Date.now() > until) throw new Error("another process holds the WhatsApp login (lease)");
      log(`lease held by another process (beat ${Math.round(r.heldForMs / 1000)} s ago), waiting`);
      await new Promise((res) => setTimeout(res, 5_000));
    }
  }

  /** Renew every 15 s. If someone else holds it now, `onLost` is called (stop at once). */
  startBeat(onLost: () => void): void {
    this.timer = setInterval(() => {
      const cur = this.read();
      if (cur && cur.token !== this.token) {
        this.stop();
        onLost();
        return;
      }
      this.store.setMeta("lease", JSON.stringify({ token: this.token, at: Date.now() }));
    }, BEAT_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  release(): void {
    this.stop();
    const cur = this.read();
    if (cur?.token === this.token) this.store.db.prepare("DELETE FROM meta WHERE key = 'lease'").run();
  }
}
