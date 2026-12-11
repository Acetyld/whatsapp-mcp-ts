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
}
