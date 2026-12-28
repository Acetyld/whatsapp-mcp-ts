import { isJidGroup, isLidUser, isPnUser, jidNormalizedUser, proto, type WAMessage } from "baileys";
import type { DB } from "./db.ts";
import type { ParsedMessage } from "./parse.ts";

export type ContactInput = {
  id?: string | null;
  lid?: string | null;
  phoneNumber?: string | null;
  name?: string | null;
  notify?: string | null;
  verifiedName?: string | null;
};

export type ChatRow = {
  jid: string;
  name: string;
  is_group: number;
  last_message_at: number | null;
  archived: number;
};

export type MessageRow = {
  rowid: number;
  id: string;
  from_me: number;
  chat_jid: string;
  sender_jid: string | null;
  ts: number;
  kind: string;
  text: string | null;
  media_type: string | null;
  file_name: string | null;
  quoted_id: string | null;
  edited_at: number | null;
  deleted_at: number | null;
};

const MAX_LIMIT = 100;

export function clampLimit(limit: number | undefined, fallback = 20): number {
  if (!limit || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

/** Escape LIKE wildcards; use with ESCAPE '\'. */
export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * FTS5 query from free text: every word quoted (so operators and quotes in the input are plain
 * text) and matched as a prefix, all words required.
 */
export function ftsQuery(input: string): string | null {
  const words = input
    .normalize("NFC")
    .split(/\s+/)
    .map((w) => w.replace(/["\u0000]/g, "").trim())
    .filter(Boolean)
    .slice(0, 12);
  if (!words.length) return null;
  return words.map((w) => `"${w}"*`).join(" ");
}

/** WhatsApp sends some names masked, like "+31∙∙∙∙∙∙∙19": useless as a name. */
export function realName(name: string | null | undefined): string | null {
  if (!name) return null;
  const n = name.trim();
  if (!n || n.includes("\u2219") || n.includes("\u2022")) return null;
  return n;
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function norm(jid: string | null | undefined): string | null {
  if (!jid) return null;
  return jidNormalizedUser(jid) || null;
}

export function phoneFromJid(jid: string): string | null {
  if (!isPnUser(jid)) return null;
  const user = jid.split("@")[0]!.split(":")[0]!;
  return `+${user}`;
}

export class Store {
  readonly db: DB;
  /** Own phone-number jid, once connected: its chat is "Bericht aan jezelf". */
  ownJid: string | null = null;

  constructor(db: DB) {
    this.db = db;
  }

  // ---------- meta ----------

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  // ---------- identities ----------

  pnForLid(lid: string): string | null {
    const row = this.db.prepare("SELECT pn FROM lid_map WHERE lid = ?").get(lid) as { pn: string } | undefined;
    return row?.pn ?? null;
  }

  lidForPn(pn: string): string | null {
    const row = this.db.prepare("SELECT lid FROM lid_map WHERE pn = ? LIMIT 1").get(pn) as { lid: string } | undefined;
    return row?.lid ?? null;
  }

  /**
   * Record that a LID and a phone number are the same person, and move whatever was stored
   * under the LID to the phone number, so one person is one chat.
   */
  addLidMapping(lidRaw: string, pnRaw: string): void {
    const lid = norm(lidRaw);
    const pn = norm(pnRaw);
    if (!lid || !pn || !isLidUser(lid) || !isPnUser(pn)) return;
    if (this.pnForLid(lid) === pn) return;
    this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO lid_map(lid, pn) VALUES (?, ?) ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn")
        .run(lid, pn);
      const lidChat = this.db.prepare("SELECT * FROM chats WHERE jid = ?").get(lid) as ChatRow | undefined;
      if (lidChat) {
        this.db
          .prepare(
            `INSERT INTO chats(jid, name, is_group, last_message_at, archived) VALUES (?, ?, 0, ?, ?)
             ON CONFLICT(jid) DO UPDATE SET
               name = coalesce(chats.name, excluded.name),
               last_message_at = CASE
                 WHEN excluded.last_message_at IS NULL THEN chats.last_message_at
                 WHEN chats.last_message_at IS NULL THEN excluded.last_message_at
                 ELSE max(chats.last_message_at, excluded.last_message_at) END,
               archived = excluded.archived`,
          )
          .run(pn, lidChat.name, lidChat.last_message_at, lidChat.archived);
        this.db.prepare("DELETE FROM chats WHERE jid = ?").run(lid);
      }
      this.db.prepare("UPDATE messages SET chat_jid = ? WHERE chat_jid = ?").run(pn, lid);
      this.db.prepare("UPDATE messages SET sender_jid = ? WHERE sender_jid = ?").run(pn, lid);
      this.db.prepare("UPDATE OR REPLACE reactions SET reactor_jid = ? WHERE reactor_jid = ?").run(pn, lid);
      this.db.prepare("UPDATE proposals SET chat_jid = ? WHERE chat_jid = ? AND status = 'wacht'").run(pn, lid);
    })();
  }

  /** The jid a person or chat is stored under: the group jid, else the phone number when known. */
  canonical(jidRaw: string | null | undefined, altRaw?: string | null): string | null {
    const jid = norm(jidRaw);
    if (!jid) return null;
    if (isJidGroup(jid)) return jid;
    const alt = norm(altRaw);
    if (isLidUser(jid)) {
      if (alt && isPnUser(alt)) {
        this.addLidMapping(jid, alt);
        return alt;
      }
      return this.pnForLid(jid) ?? jid;
    }
    if (isPnUser(jid) && alt && isLidUser(alt)) this.addLidMapping(alt, jid);
    return jid;
  }

  /** Both forms of a person's jid that we know of. */
  aliases(jid: string): string[] {
    const out = new Set([jid]);
    if (isLidUser(jid)) {
      const pn = this.pnForLid(jid);
      if (pn) out.add(pn);
    } else if (isPnUser(jid)) {
      for (const r of this.db.prepare("SELECT lid FROM lid_map WHERE pn = ?").all(jid) as { lid: string }[]) {
        out.add(r.lid);
      }
    }
    return [...out];
  }

  upsertContacts(contacts: ContactInput[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO contacts(jid, name, notify, verified_name, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(jid) DO UPDATE SET
         name = coalesce(excluded.name, contacts.name),
         notify = coalesce(excluded.notify, contacts.notify),
         verified_name = coalesce(excluded.verified_name, contacts.verified_name),
         updated_at = excluded.updated_at`,
    );
    this.db.transaction(() => {
      for (const c of contacts) {
        const id = norm(c.id);
        const lid = norm(c.lid) ?? (id && isLidUser(id) ? id : null);
        const pn = norm(c.phoneNumber) ?? (id && isPnUser(id) ? id : null);
        if (lid && pn) this.addLidMapping(lid, pn);
        const target = pn ?? lid ?? id;
        if (!target || isJidGroup(target)) continue;
        const name = realName(c.name);
        const notify = realName(c.notify);
        const verified = realName(c.verifiedName);
        if (!name && !notify && !verified) continue;
        stmt.run(target, name, notify, verified, now());
      }
    })();
  }

  setPushName(jid: string, pushName: string): void {
    this.upsertContacts([{ id: jid, notify: pushName }]);
  }

  // ---------- chats ----------

  upsertChat(jidRaw: string, fields: { name?: string | null; archived?: boolean | null; lastMessageAt?: number | null }): void {
    const jid = this.canonical(jidRaw);
    if (!jid || jid === "status@broadcast" || jid.endsWith("@newsletter") || jid.endsWith("@broadcast")) return;
    this.db
      .prepare(
        `INSERT INTO chats(jid, name, is_group, last_message_at, archived) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET
           name = coalesce(excluded.name, chats.name),
           last_message_at = CASE
                 WHEN excluded.last_message_at IS NULL THEN chats.last_message_at
                 WHEN chats.last_message_at IS NULL THEN excluded.last_message_at
                 ELSE max(chats.last_message_at, excluded.last_message_at) END,
           archived = coalesce(?, chats.archived)`,
      )
      .run(
        jid,
        realName(fields.name),
        isJidGroup(jid) ? 1 : 0,
        fields.lastMessageAt ?? null,
        fields.archived ? 1 : 0,
        fields.archived === undefined || fields.archived === null ? null : fields.archived ? 1 : 0,
      );
  }

  deleteChat(jidRaw: string): void {
    const jid = this.canonical(jidRaw);
    if (!jid) return;
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM messages WHERE chat_jid = ?").run(jid);
      this.db.prepare("DELETE FROM chats WHERE jid = ?").run(jid);
    })();
  }

  // ---------- messages ----------

  /** Store a message once. Returns false when it was already stored (a re-delivery). */
  saveMessage(p: ParsedMessage, msg: WAMessage | null): boolean {
    const chat = this.canonical(p.chatJid, p.chatAlt);
    if (!chat) return false;
    const sender = p.fromMe ? null : this.canonical(p.senderJid, p.senderAlt);
    const raw = msg ? Buffer.from(proto.WebMessageInfo.encode(msg as proto.IWebMessageInfo).finish()) : null;
    let inserted = false;
    this.db.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO messages(id, from_me, chat_jid, sender_jid, ts, kind, text, media_type, file_name, quoted_id, raw)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id, from_me) DO NOTHING`,
        )
        .run(p.id, p.fromMe ? 1 : 0, chat, sender, p.ts, p.kind, p.text, p.mediaType, p.fileName, p.quotedId, raw);
      inserted = res.changes > 0;
      this.upsertChat(chat, { lastMessageAt: p.ts });
      if (sender && p.pushName) this.setPushName(sender, p.pushName);
    })();
    return inserted;
  }

  applyEdit(targetId: string, text: string | null, ts: number): boolean {
    const res = this.db
      .prepare("UPDATE messages SET text = ?, edited_at = ? WHERE id = ? AND deleted_at IS NULL")
      .run(text, ts, targetId);
    return res.changes > 0;
  }

  /** Deleted for everyone: keep that it existed, drop what it said. */
  applyRevoke(targetId: string, ts: number): boolean {
    const res = this.db
      .prepare("UPDATE messages SET text = NULL, file_name = NULL, raw = NULL, deleted_at = ? WHERE id = ?")
      .run(ts, targetId);
    this.db.prepare("DELETE FROM reactions WHERE target_id = ?").run(targetId);
    return res.changes > 0;
  }

  applyReaction(targetId: string, reactorRaw: string, emoji: string, ts: number): void {
    const reactor = reactorRaw === "me" ? "me" : this.canonical(reactorRaw) ?? reactorRaw;
    if (!emoji) {
      this.db.prepare("DELETE FROM reactions WHERE target_id = ? AND reactor_jid = ?").run(targetId, reactor);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO reactions(target_id, reactor_jid, emoji, ts) VALUES (?, ?, ?, ?)
         ON CONFLICT(target_id, reactor_jid) DO UPDATE SET emoji = excluded.emoji, ts = excluded.ts
         WHERE excluded.ts >= reactions.ts`,
      )
      .run(targetId, reactor, emoji, ts);
  }

  /** WhatsApp refused a message of our own: it was stored when it left, but it is not in the chat. */
  dropRefused(id: string): void {
    this.db.prepare("DELETE FROM messages WHERE id = ? AND from_me = 1").run(id);
  }

  /** The stored WhatsApp message, for quoting it in a reply or answering a retry request. */
  getWAMessage(id: string, opts: { fromMeOnly?: boolean } = {}): WAMessage | null {
    const row = this.db
      .prepare(
        `SELECT raw FROM messages WHERE id = ? AND raw IS NOT NULL ${opts.fromMeOnly ? "AND from_me = 1" : ""}
         ORDER BY from_me DESC LIMIT 1`,
      )
      .get(id) as { raw: Buffer } | undefined;
    if (!row) return null;
    return proto.WebMessageInfo.decode(row.raw) as WAMessage;
  }

  getMessageRow(id: string): MessageRow | null {
    return (
      (this.db
        .prepare(
          `SELECT rowid, id, from_me, chat_jid, sender_jid, ts, kind, text, media_type, file_name, quoted_id, edited_at, deleted_at
           FROM messages WHERE id = ? ORDER BY from_me DESC LIMIT 1`,
        )
        .get(id) as MessageRow | undefined) ?? null
    );
  }

  /** The newest message of a chat, in the order `berichten` and `chats` show. */
  lastMessage(chatJid: string): MessageRow | null {
    return (
      (this.db
        .prepare(
          `SELECT rowid, id, from_me, chat_jid, sender_jid, ts, kind, text, media_type, file_name, quoted_id, edited_at, deleted_at
           FROM messages WHERE chat_jid = ? ORDER BY ts DESC, rowid DESC LIMIT 1`,
        )
        .get(chatJid) as MessageRow | undefined) ?? null
    );
  }

  /** Something came in that cannot be shown (a missed call, a message that could not be decrypted): remember it. */
  noteUnreadable(jid: string, id: string, ts: number): void {
    const key = `onleesbaar:${jid}`;
    const list = JSON.parse(this.getMeta(key) ?? "[]") as { id: string; ts: number }[];
    if (list.some((x) => x.id === id)) return;
    this.setMeta(key, JSON.stringify([...list, { id, ts }].slice(-50)));
  }

  /** Delivered readable after all, as a message or as something else (a reaction, an edit). */
  clearUnreadable(jid: string, id: string): void {
    for (const j of this.aliases(jid)) {
      const key = `onleesbaar:${j}`;
      const list = JSON.parse(this.getMeta(key) ?? "[]") as { id: string; ts: number }[];
      if (list.some((x) => x.id === id)) this.setMeta(key, JSON.stringify(list.filter((x) => x.id !== id)));
    }
  }

  /**
   * Whether something is waiting in this chat that cannot be shown. No longer once the owner wrote
   * something later on his own device: then he has seen the chat. What this server sent does not count.
   */
  hasUnreadable(jid: string): boolean {
    const own = this.db
      .prepare(
        `SELECT max(ts) AS ts FROM messages WHERE chat_jid = ? AND from_me = 1
         AND id NOT IN (SELECT sent_id FROM proposals WHERE sent_id IS NOT NULL)`,
      )
      .get(jid) as { ts: number | null };
    return this.aliases(jid)
      .flatMap((j) => JSON.parse(this.getMeta(`onleesbaar:${j}`) ?? "[]") as { id: string; ts: number }[])
      .some((x) => x.ts > (own.ts ?? 0));
  }

  isArchived(jid: string): boolean {
    const row = this.db.prepare("SELECT archived FROM chats WHERE jid = ?").get(jid) as { archived: number } | undefined;
    return row?.archived === 1;
  }

  reactionsFor(ids: string[]): Map<string, { emoji: string; by: string }[]> {
    const out = new Map<string, { emoji: string; by: string }[]>();
    if (!ids.length) return out;
    const rows = this.db
      .prepare(
        `SELECT target_id, reactor_jid, emoji FROM reactions WHERE target_id IN (${ids.map(() => "?").join(",")}) ORDER BY ts`,
      )
      .all(...ids) as { target_id: string; reactor_jid: string; emoji: string }[];
    for (const r of rows) {
      const list = out.get(r.target_id) ?? [];
      list.push({ emoji: r.emoji, by: r.reactor_jid });
      out.set(r.target_id, list);
    }
    return out;
  }

  /** Stored photo/voice files for these messages, keyed "id:from_me". */
  mediaFor(rows: { id: string; from_me: number }[]): Map<string, { bytes: number; mime: string | null; tr_state: string | null }> {
    const out = new Map<string, { bytes: number; mime: string | null; tr_state: string | null }>();
    const ids = [...new Set(rows.filter((r) => r.id).map((r) => r.id))];
    if (!ids.length) return out;
    const found = this.db
      .prepare(
        `SELECT message_id, from_me, bytes, mime, tr_state FROM media WHERE message_id IN (${ids.map(() => "?").join(",")})`,
      )
      .all(...ids) as { message_id: string; from_me: number; bytes: number; mime: string | null; tr_state: string | null }[];
    for (const f of found) out.set(`${f.message_id}:${f.from_me}`, { bytes: f.bytes, mime: f.mime, tr_state: f.tr_state });
    return out;
  }

  // ---------- groups ----------

  getGroupMeta<T>(jid: string, maxAgeSeconds: number): T | null {
    const row = this.db.prepare("SELECT data, updated_at FROM group_meta WHERE jid = ?").get(jid) as
      | { data: string; updated_at: number }
      | undefined;
    if (!row || now() - row.updated_at > maxAgeSeconds) return null;
    return JSON.parse(row.data) as T;
  }

  setGroupMeta(jid: string, subject: string | null, data: unknown): void {
    this.db
      .prepare(
        `INSERT INTO group_meta(jid, subject, data, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET subject = coalesce(excluded.subject, group_meta.subject), data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(jid, subject, JSON.stringify(data), now());
    if (subject) this.upsertChat(jid, { name: subject });
  }

  invalidateGroupMeta(jid: string): void {
    this.db.prepare("UPDATE group_meta SET updated_at = 0 WHERE jid = ?").run(jid);
  }

  // ---------- names ----------

  nameFor(jid: string | null): string | null {
    if (!jid) return null;
    if (jid === "me") return "ik";
    if (this.ownJid && (jid === this.ownJid || this.pnForLid(jid) === this.ownJid)) return "ik (bericht aan jezelf)";
    if (isJidGroup(jid)) {
      const row = this.db
        .prepare("SELECT coalesce(c.name, g.subject) AS n FROM (SELECT ? AS jid) x LEFT JOIN chats c ON c.jid = x.jid LEFT JOIN group_meta g ON g.jid = x.jid")
        .get(jid) as { n: string | null } | undefined;
      return row?.n ?? null;
    }
    const aliases = this.aliases(jid);
    const row = this.db
      .prepare(
        `SELECT name, verified_name, notify FROM contacts WHERE jid IN (${aliases.map(() => "?").join(",")})
         ORDER BY (name IS NOT NULL) DESC, (verified_name IS NOT NULL) DESC LIMIT 1`,
      )
      .get(...aliases) as { name: string | null; verified_name: string | null; notify: string | null } | undefined;
    const chat = this.db.prepare("SELECT name FROM chats WHERE jid = ?").get(jid) as { name: string | null } | undefined;
    return realName(row?.name) || realName(row?.verified_name) || realName(chat?.name) || realName(row?.notify) || null;
  }

  /** Name, phone number (when known) and jid of a person or group, for tool output. */
  who(jid: string | null): { naam: string; nummer: string | null; jid: string } | null {
    if (!jid) return null;
    if (jid === "me") return { naam: "ik", nummer: null, jid: "me" };
    const pn = isLidUser(jid) ? this.pnForLid(jid) : jid;
    const nummer = pn ? phoneFromJid(pn) : null;
    return { naam: this.nameFor(jid) ?? nummer ?? "onbekend", nummer, jid };
  }

  // ---------- retention ----------

  prune(retentionDays: number): { messages: number; reactions: number; proposals: number } {
    const cutoff = now() - retentionDays * 86400;
    return this.db.transaction(() => {
      // Imported history (src/import-chat.ts) is kept: it cannot be fetched again.
      const messages = this.db.prepare("DELETE FROM messages WHERE ts < ? AND id NOT LIKE 'import-%'").run(cutoff).changes;
      const reactions = this.db
        .prepare("DELETE FROM reactions WHERE ts < ? OR target_id NOT IN (SELECT id FROM messages)")
        .run(cutoff).changes;
      const proposals = this.db
        .prepare("DELETE FROM proposals WHERE created_at < ? AND status != 'wacht'")
        .run(cutoff).changes;
      return { messages, reactions, proposals };
    })();
  }
}
