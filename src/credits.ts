import type { Store } from "./store.ts";

export type Credit = {
  id: number;
  chat_jid: string;
  name: string;
  granted: number;
  used: number;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
};

export const MAX_CREDIT = 10;

function now(): number {
  return Math.floor(Date.now() / 1000);
}

/** The last second of the current day in Dutch time (Europe/Amsterdam), as unix seconds. */
export function endOfDayAmsterdam(at: number = Date.now()): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Amsterdam",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  const elapsed = (Number(parts.hour) % 24) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
  return Math.floor(at / 1000) - elapsed + 86400 - 1;
}

/**
 * A credit lets the next few messages to one chat go without a new approval prompt. It is granted only
 * together with an approved `versturen` call (the user saw "en_daarna" in the prompt), holds for one chat,
 * and ends when it is used up, at the end of the day or when it is revoked.
 */
export class Credits {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private get db() {
    return this.store.db;
  }

  /** A new credit for this chat; an older active one for the same chat is replaced. */
  grant(chatJid: string, name: string, count: number, expiresAt: number = endOfDayAmsterdam()): Credit {
    const n = Math.max(0, Math.min(MAX_CREDIT, Math.floor(count)));
    const t = now();
    this.db
      .prepare("UPDATE credits SET revoked_at = ? WHERE chat_jid = ? AND revoked_at IS NULL AND used < granted AND expires_at > ?")
      .run(t, chatJid, t);
    const r = this.db
      .prepare("INSERT INTO credits (chat_jid, name, granted, used, created_at, expires_at) VALUES (?, ?, ?, 0, ?, ?)")
      .run(chatJid, name, n, t, expiresAt);
    return this.db.prepare("SELECT * FROM credits WHERE id = ?").get(r.lastInsertRowid) as Credit;
  }

  active(chatJid?: string): Credit[] {
    const t = now();
    const sql =
      "SELECT * FROM credits WHERE revoked_at IS NULL AND used < granted AND expires_at > ?" + (chatJid ? " AND chat_jid = ?" : "") + " ORDER BY created_at";
    return (chatJid ? this.db.prepare(sql).all(t, chatJid) : this.db.prepare(sql).all(t)) as Credit[];
  }

  /** Takes one message from the active credit of this chat, or returns null. One conditional UPDATE, so two calls cannot share the last one. */
  take(chatJid: string): Credit | null {
    const c = this.active(chatJid)[0];
    if (!c) return null;
    const r = this.db
      .prepare("UPDATE credits SET used = used + 1 WHERE id = ? AND revoked_at IS NULL AND used < granted AND expires_at > ?")
      .run(c.id, now());
    if (r.changes !== 1) return null;
    return this.db.prepare("SELECT * FROM credits WHERE id = ?").get(c.id) as Credit;
  }

  /** Gives a message back when it was not sent. */
  giveBack(id: number): void {
    this.db.prepare("UPDATE credits SET used = used - 1 WHERE id = ? AND used > 0").run(id);
  }

  /** Ends the credit of one chat, or all credits. Returns how many ended. */
  revoke(chatJid?: string): number {
    const t = now();
    const sql = "UPDATE credits SET revoked_at = ? WHERE revoked_at IS NULL AND used < granted AND expires_at > ?" + (chatJid ? " AND chat_jid = ?" : "");
    const r = chatJid ? this.db.prepare(sql).run(t, t, chatJid) : this.db.prepare(sql).run(t, t);
    return r.changes;
  }
}
