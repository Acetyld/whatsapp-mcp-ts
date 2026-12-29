import { openStateDb, type DB } from "./db.ts";

/**
 * What the server needs while the vault is locked, in a small plain database (state.db): the lease,
 * the time of the last message, the outcome of a practice unlock. Never names, numbers or text.
 */
export class State {
  readonly db: DB;

  constructor(db: DB) {
    this.db = db;
  }

  static open(dataDir: string): State {
    return new State(openStateDb(dataDir));
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  /** Right before a message leaves. Kept as long as the messages can be. */
  noteSent(id: string, at?: number): void {
    const t = Math.floor(Date.now() / 1000);
    this.db.prepare("DELETE FROM verzonden WHERE ts < ?").run(t - 400 * 86_400);
    this.db.prepare("INSERT OR IGNORE INTO verzonden(id, ts) VALUES (?, ?)").run(id, at ?? t);
  }

  noteRefused(id: string): void {
    this.db
      .prepare("INSERT INTO verzonden(id, ts, geweigerd) VALUES (?, ?, 1) ON CONFLICT(id) DO UPDATE SET geweigerd = 1")
      .run(id, Math.floor(Date.now() / 1000));
  }

  isSent(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM verzonden WHERE id = ?").get(id));
  }

  isRefused(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM verzonden WHERE id = ? AND geweigerd = 1").get(id));
  }

  /** Everything that left through this server in the last hour, whatever the way, also before a restart. */
  sentLastHour(): number {
    return (this.db.prepare("SELECT count(*) AS n FROM verzonden WHERE geweigerd = 0 AND ts > ?").get(Math.floor(Date.now() / 1000) - 3600) as { n: number }).n;
  }
}
