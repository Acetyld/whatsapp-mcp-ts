import { isJidGroup } from "baileys";
import { clampLimit, ftsQuery, likeEscape, type ChatRow, type MessageRow, type Store } from "./store.ts";

const MSG_COLS =
  "m.rowid, m.id, m.from_me, m.chat_jid, m.sender_jid, m.ts, m.kind, m.text, m.media_type, m.file_name, m.quoted_id, m.edited_at, m.deleted_at";

const TZ = process.env.TZ || "Europe/Amsterdam";
const fmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function formatTime(ts: number | null): string | null {
  if (!ts) return null;
  return fmt.format(new Date(ts * 1000));
}

/** "2026-12-01" or "2026-12-01 14:30" (Amsterdam time) or a unix timestamp, to seconds. */
export function parseTime(input: string | undefined | null): number | null {
  if (!input) return null;
  const s = input.trim();
  if (/^\d{9,11}$/.test(s)) return Number(s);
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(s);
  if (!m) throw new Error(`tijd "${s}" niet begrepen, gebruik JJJJ-MM-DD of JJJJ-MM-DD UU:MM`);
  const [, y, mo, d, h = "00", mi = "00"] = m;
  // Interpret as Amsterdam wall-clock time: find the offset at that moment.
  const guess = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  const shown = fmt.format(new Date(guess)).replace(" ", "T") + ":00Z";
  const offset = Date.parse(shown) - guess;
  return Math.floor((guess - offset) / 1000);
}

export const KIND_LABEL: Record<string, string> = {
  image: "[foto]",
  video: "[video]",
  gif: "[gif]",
  audio: "[audio]",
  voice: "[spraakbericht]",
  document: "[document]",
  sticker: "[sticker]",
  location: "[locatie]",
  contact: "[contact]",
  poll: "[peiling]",
  event: "[afspraak]",
  other: "[bericht]",
};

export type MessageOut = {
  id: string;
  tijd: string | null;
  chat?: string;
  chat_jid?: string;
  van: string;
  van_jid: string | null;
  van_mij: boolean;
  soort: string;
  tekst: string | null;
  bestand?: string;
  /** A photo, voice message, video or document that is stored: fetch it with media_ophalen. */
  media?: { bytes: number; soort: string; transcriptie?: string };
  /** The text of this voice message is a machine transcription and can contain mistakes. */
  getranscribeerd?: boolean;
  /** Voice messages only: klaar, wacht (not done yet), mislukt, uit (no endpoint), te_lang, leeg or geen_bestand (nothing was stored, so it cannot be transcribed). */
  transcriptie?: string;
  citeert?: { id: string; tekst: string | null };
  bewerkt?: boolean;
  verwijderd?: boolean;
  reacties?: { emoji: string; van: string }[];
};

function preview(row: MessageRow | null): string | null {
  if (!row) return null;
  if (row.deleted_at) return "[verwijderd]";
  const label = row.kind === "text" ? "" : KIND_LABEL[row.kind] ?? "";
  const text = row.text ? (row.text.length > 120 ? `${row.text.slice(0, 117)}...` : row.text) : "";
  return [label, text].filter(Boolean).join(" ") || null;
}

export class Queries {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private get db() {
    return this.store.db;
  }

  formatMessages(rows: MessageRow[], withChat: boolean): MessageOut[] {
    const reactions = this.store.reactionsFor(rows.map((r) => r.id));
    const quotedIds = [...new Set(rows.map((r) => r.quoted_id).filter((x): x is string => Boolean(x)))];
    const quoted = new Map<string, MessageRow>();
    for (const id of quotedIds) {
      const q = this.store.getMessageRow(id);
      if (q) quoted.set(id, q);
    }
    const media = this.store.mediaFor(rows);
    const names = new Map<string, string>();
    const nameOf = (jid: string | null, fromMe: boolean): string => {
      if (fromMe) return "ik";
      if (!jid) return "onbekend";
      if (!names.has(jid)) names.set(jid, this.store.who(jid)?.naam ?? "onbekend");
      return names.get(jid)!;
    };
    return rows.map((r) => {
      const out: MessageOut = {
        id: r.id,
        tijd: formatTime(r.ts),
        van: nameOf(r.sender_jid ?? (isJidGroup(r.chat_jid) ? null : r.chat_jid), r.from_me === 1),
        van_jid: r.from_me ? null : r.sender_jid ?? r.chat_jid,
        van_mij: r.from_me === 1,
        soort: r.kind,
        tekst: r.deleted_at ? null : r.text ?? (r.kind === "text" ? "" : KIND_LABEL[r.kind] ?? null),
      };
      if (withChat) {
        out.chat = this.store.who(r.chat_jid)?.naam ?? r.chat_jid;
        out.chat_jid = r.chat_jid;
      }
      if (r.file_name) out.bestand = r.file_name;
      const m = media.get(`${r.id}:${r.from_me}`);
      if (m && !r.deleted_at) {
        out.media = { bytes: m.bytes, soort: m.mime?.split(";")[0]?.trim() || r.kind };
        if (m.tr_state) out.media.transcriptie = m.tr_state;
      }
      // A voice message has no caption: its text is a machine transcription, so say so.
      if ((r.kind === "voice" || r.kind === "audio") && !r.deleted_at) {
        if (r.text) out.getranscribeerd = true;
        out.transcriptie = r.text ? "klaar" : m ? (m.tr_state ?? "wacht") : "geen_bestand";
      }
      if (r.quoted_id) out.citeert = { id: r.quoted_id, tekst: preview(quoted.get(r.quoted_id) ?? null) };
      if (r.edited_at) out.bewerkt = true;
      if (r.deleted_at) out.verwijderd = true;
      const rx = reactions.get(r.id);
      if (rx?.length) out.reacties = rx.map((x) => ({ emoji: x.emoji, van: x.by === "me" ? "ik" : nameOf(x.by, false) }));
      return out;
    });
  }

  listChats(opts: { zoek?: string; soort?: "alle" | "groepen" | "personen"; limit?: number; offset?: number; gearchiveerd?: boolean }) {
    const limit = clampLimit(opts.limit, 20);
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    // Without a search: chats with activity. With a search: every known chat, also from the initial sync.
    const where: string[] = opts.zoek?.trim() ? [] : ["c.last_message_at IS NOT NULL"];
    const params: unknown[] = [];
    if (opts.soort === "groepen") where.push("c.is_group = 1");
    if (opts.soort === "personen") where.push("c.is_group = 0");
    if (!opts.gearchiveerd) where.push("c.archived = 0");
    if (opts.zoek?.trim()) {
      const like = `%${likeEscape(opts.zoek.trim())}%`;
      where.push(`(
        c.name LIKE ? ESCAPE '\\' OR c.jid LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM group_meta g WHERE g.jid = c.jid AND g.subject LIKE ? ESCAPE '\\')
        OR EXISTS (SELECT 1 FROM contacts k WHERE (k.jid = c.jid OR k.jid IN (SELECT lid FROM lid_map WHERE pn = c.jid))
                   AND (k.name LIKE ? ESCAPE '\\' OR k.notify LIKE ? ESCAPE '\\' OR k.verified_name LIKE ? ESCAPE '\\')))`);
      params.push(like, like, like, like, like, like);
    }
    const rows = this.db
      .prepare(
        `SELECT c.* FROM chats c ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY c.last_message_at IS NULL, c.last_message_at DESC, c.name LIMIT ? OFFSET ?`,
      )
      .all(...params, limit + 1, offset) as ChatRow[];
    const more = rows.length > limit;
    const chats = rows.slice(0, limit).map((c) => {
      const last = this.db
        .prepare(`SELECT ${MSG_COLS} FROM messages m WHERE m.chat_jid = ? ORDER BY m.ts DESC, m.rowid DESC LIMIT 1`)
        .get(c.jid) as MessageRow | undefined;
      const who = this.store.who(c.jid);
      return {
        chat_jid: c.jid,
        naam: who?.naam ?? c.jid,
        nummer: who?.nummer ?? undefined,
        groep: c.is_group === 1,
        gearchiveerd: c.archived === 1 ? true : undefined,
        laatste_bericht: formatTime(c.last_message_at),
        laatste: last
          ? `${last.from_me ? "ik" : this.store.who(last.sender_jid ?? c.jid)?.naam ?? "?"}: ${preview(last) ?? ""}`
          : null,
      };
    });
    return { chats, meer: more, volgende_offset: more ? offset + limit : undefined };
  }

  /** A chat by jid, phone number or (part of a) name. Throws when it is not one clear chat. */
  resolveChat(input: string): string {
    const s = input.trim();
    if (!s) throw new Error("geen chat opgegeven");
    if (s.includes("@")) {
      const jid = this.store.canonical(s);
      if (!jid) throw new Error(`chat "${s}" niet gevonden`);
      return jid;
    }
    const digits = s.replace(/[\s\-()+]/g, "");
    if (/^\d{8,15}$/.test(digits)) {
      const nl = digits.startsWith("06") ? `31${digits.slice(1)}` : digits.startsWith("00") ? digits.slice(2) : digits;
      return `${nl}@s.whatsapp.net`;
    }
    const found = this.listChats({ zoek: s, limit: 6, gearchiveerd: true }).chats;
    const exact = found.filter((c) => c.naam.toLowerCase() === s.toLowerCase());
    if (exact.length === 1) return exact[0]!.chat_jid;
    if (found.length === 1) return found[0]!.chat_jid;
    if (!found.length) {
      // No chat yet (someone you never wrote to): fall back to the address book.
      const contacts = this.searchContacts(s, 6).contacten;
      const exactContact = contacts.filter((c) => c.naam.toLowerCase() === s.toLowerCase());
      if (exactContact.length === 1) return exactContact[0]!.jid;
      if (contacts.length === 1) return contacts[0]!.jid;
      if (!contacts.length) throw new Error(`geen chat of contact gevonden voor "${s}"`);
      throw new Error(
        `meerdere contacten passen bij "${s}": ${contacts.map((c) => `${c.naam} (${c.jid})`).join("; ")}. Gebruik de jid.`,
      );
    }
    throw new Error(
      `meerdere chats passen bij "${s}": ${found.map((c) => `${c.naam} (${c.chat_jid})`).join("; ")}. Gebruik de chat_jid.`,
    );
  }

  messages(chatJid: string, opts: { limit?: number; voor?: number | null; na?: number | null }) {
    const limit = clampLimit(opts.limit, 30);
    const where = ["m.chat_jid = ?"];
    const params: unknown[] = [chatJid];
    if (opts.voor) {
      where.push("m.ts < ?");
      params.push(opts.voor);
    }
    if (opts.na) {
      where.push("m.ts >= ?");
      params.push(opts.na);
    }
    // With only "na": the oldest after that moment. Otherwise: the newest.
    const order = opts.na && !opts.voor ? "ASC" : "DESC";
    const rows = this.db
      .prepare(`SELECT ${MSG_COLS} FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.ts ${order}, m.rowid ${order} LIMIT ?`)
      .all(...params, limit + 1) as MessageRow[];
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    if (order === "DESC") page.reverse();
    return { berichten: this.formatMessages(page, false), meer: more };
  }

  search(q: string, opts: { chatJid?: string | null; van?: number | null; tot?: number | null; limit?: number }) {
    const match = ftsQuery(q);
    if (!match) throw new Error("lege zoekterm");
    const limit = clampLimit(opts.limit, 20);
    const where = ["messages_fts MATCH ?", "m.deleted_at IS NULL"];
    const params: unknown[] = [match];
    if (opts.chatJid) {
      where.push("m.chat_jid = ?");
      params.push(opts.chatJid);
    }
    if (opts.van) {
      where.push("m.ts >= ?");
      params.push(opts.van);
    }
    if (opts.tot) {
      where.push("m.ts < ?");
      params.push(opts.tot);
    }
    const rows = this.db
      .prepare(
        `SELECT ${MSG_COLS} FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
         WHERE ${where.join(" AND ")} ORDER BY m.ts DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as MessageRow[];
    return { berichten: this.formatMessages(rows.slice(0, limit), true), meer: rows.length > limit };
  }

  context(id: string, around: number) {
    const target = this.store.getMessageRow(id);
    if (!target) throw new Error(`bericht ${id} niet gevonden`);
    const n = Math.max(1, Math.min(25, Math.floor(around)));
    // Order by (ts, rowid) so messages with the same second are not lost.
    const before = this.db
      .prepare(
        `SELECT ${MSG_COLS} FROM messages m WHERE m.chat_jid = ? AND (m.ts < ? OR (m.ts = ? AND m.rowid < ?))
         ORDER BY m.ts DESC, m.rowid DESC LIMIT ?`,
      )
      .all(target.chat_jid, target.ts, target.ts, target.rowid, n) as MessageRow[];
    const after = this.db
      .prepare(
        `SELECT ${MSG_COLS} FROM messages m WHERE m.chat_jid = ? AND (m.ts > ? OR (m.ts = ? AND m.rowid > ?))
         ORDER BY m.ts ASC, m.rowid ASC LIMIT ?`,
      )
      .all(target.chat_jid, target.ts, target.ts, target.rowid, n) as MessageRow[];
    const rows = [...before.reverse(), target, ...after];
    return {
      chat: this.store.who(target.chat_jid)?.naam ?? target.chat_jid,
      chat_jid: target.chat_jid,
      berichten: this.formatMessages(rows, false),
    };
  }

  searchContacts(q: string, limit?: number) {
    const s = q.trim();
    if (!s) throw new Error("lege zoekterm");
    const like = `%${likeEscape(s)}%`;
    const digits = s.replace(/\D/g, "");
    const n = clampLimit(limit, 20);
    const rows = this.db
      .prepare(
        `SELECT jid FROM contacts
         WHERE name LIKE ? ESCAPE '\\' OR notify LIKE ? ESCAPE '\\' OR verified_name LIKE ? ESCAPE '\\'
            OR (? != '' AND jid LIKE ? ESCAPE '\\')
         UNION
         SELECT jid FROM chats WHERE name LIKE ? ESCAPE '\\' OR (? != '' AND jid LIKE ? ESCAPE '\\')
         LIMIT ?`,
      )
      .all(like, like, like, digits, `%${digits}%`, like, digits, `%${digits}%`, n * 2) as { jid: string }[];
    const seen = new Set<string>();
    const out: { naam: string; nummer: string | null; jid: string; groep: boolean }[] = [];
    for (const r of rows) {
      const jid = this.store.canonical(r.jid) ?? r.jid;
      if (seen.has(jid)) continue;
      seen.add(jid);
      const who = this.store.who(jid)!;
      out.push({ ...who, groep: Boolean(isJidGroup(jid)) });
      if (out.length >= n) break;
    }
    return { contacten: out };
  }
}
