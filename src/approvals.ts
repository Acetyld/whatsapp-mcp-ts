import { randomBytes } from "node:crypto";
import type { Store } from "./store.ts";
import type { Outgoing } from "./uploads.ts";

export type ProposalStatus = "wacht" | "bezig" | "verstuurd" | "mislukt" | "onbekend" | "ingetrokken" | "vervallen";

export type Proposal = {
  id: string;
  chat_jid: string;
  text: string;
  quoted_id: string | null;
  created_at: number;
  expires_at: number;
  status: ProposalStatus;
  approval_text: string | null;
  decided_at: number | null;
  sent_id: string | null;
  error: string | null;
  upload_id: string | null;
  media_file: string | null;
  media_name: string | null;
  media_mime: string | null;
  media_soort: string | null;
  media_bytes: number | null;
  media_sha256: string | null;
};

export const MAX_TEXT = 4096;

function now(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Messages wait here until the user says yes in the chat. A proposal is sent at most once:
 * the switch from "wacht" to "bezig" is a single conditional UPDATE, so two approvals of the
 * same id cannot both send.
 */
export class Approvals {
  readonly store: Store;
  readonly ttlSeconds: number;
  readonly maxPerHour: number;
  /** Messages that left another way and count for the same limit. */
  private readonly ook: () => number;

  constructor(store: Store, opts: { ttlMinutes: number; maxPerHour: number; ook?: () => number }) {
    this.store = store;
    this.ttlSeconds = opts.ttlMinutes * 60;
    this.maxPerHour = opts.maxPerHour;
    this.ook = opts.ook ?? (() => 0);
  }

  private get db() {
    return this.store.db;
  }

  get(id: string): Proposal | null {
    this.expire();
    return (this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as Proposal | undefined) ?? null;
  }

  /** Proposals that wait longer than the TTL lapse. */
  expire(): void {
    this.db
      .prepare("UPDATE proposals SET status = 'vervallen', decided_at = ? WHERE status = 'wacht' AND expires_at <= ?")
      .run(now(), now());
  }

  /** On start: nothing may stay "wacht" or "bezig" from a previous process. */
  expireAllOnStart(): void {
    this.db
      .prepare("UPDATE proposals SET status = 'vervallen', decided_at = ? WHERE status = 'wacht'")
      .run(now());
    this.db
      .prepare(
        "UPDATE proposals SET status = 'onbekend', decided_at = ?, error = 'de server startte opnieuw tijdens het versturen' WHERE status = 'bezig'",
      )
      .run(now());
  }

  /**
   * A new proposal, or the waiting one with exactly the same chat, text, quote and upload (so a repeated
   * call does not queue the same message twice). With a file the text is its caption and may be empty.
   */
  propose(
    chatJid: string,
    text: string,
    quotedId: string | null,
    media: Outgoing | null = null,
  ): { proposal: Proposal; existing: boolean } {
    this.expire();
    const clean = text.replace(/\r\n/g, "\n");
    if (!clean.trim() && !media) throw new Error("lege tekst");
    if (clean.length > MAX_TEXT) throw new Error(`tekst is langer dan ${MAX_TEXT} tekens`);
    const same = this.db
      .prepare(
        "SELECT * FROM proposals WHERE status = 'wacht' AND chat_jid = ? AND text = ? AND coalesce(quoted_id, '') = ? AND coalesce(upload_id, '') = ?",
      )
      .get(chatJid, clean, quotedId ?? "", media?.upload_id ?? "") as Proposal | undefined;
    if (same) return { proposal: same, existing: true };
    const id = `wa-${randomBytes(4).toString("hex")}`;
    const t = now();
    this.db
      .prepare(
        `INSERT INTO proposals(id, chat_jid, text, quoted_id, created_at, expires_at, status,
           upload_id, media_file, media_name, media_mime, media_soort, media_bytes, media_sha256)
         VALUES (?, ?, ?, ?, ?, ?, 'wacht', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, chatJid, clean, quotedId, t, t + this.ttlSeconds,
        media?.upload_id ?? null, media?.file || null, media?.name ?? null, media?.mime ?? null,
        media?.soort ?? null, media?.bytes ?? null, media?.sha256 ?? null,
      );
    return { proposal: this.get(id)!, existing: false };
  }

  /** The kept files that a waiting or busy proposal still needs. */
  filesInUse(): Set<string> {
    this.expire();
    const rows = this.db
      .prepare("SELECT media_file FROM proposals WHERE media_file IS NOT NULL AND status IN ('wacht', 'bezig')")
      .all() as { media_file: string }[];
    return new Set(rows.map((r) => r.media_file));
  }

  sentLastHour(): number {
    const row = this.db
      .prepare("SELECT count(*) AS n FROM proposals WHERE status IN ('verstuurd', 'bezig', 'onbekend') AND decided_at > ?")
      .get(now() - 3600) as { n: number };
    return row.n + this.ook();
  }

  /** Why nothing may be sent right now (too many in the last hour), or null. */
  limitReached(): string | null {
    if (this.sentLastHour() < this.maxPerHour) return null;
    return `limiet bereikt: al ${this.maxPerHour} berichten verstuurd in het afgelopen uur, probeer het later`;
  }

  /** Claim a waiting proposal for sending. Throws with the reason when that is not allowed. */
  claim(id: string, approvalText: string): Proposal {
    const words = approvalText.trim();
    if (!words) throw new Error("akkoord ontbreekt: geef het antwoord van de gebruiker letterlijk mee");
    const p = this.get(id);
    if (!p) throw new Error(`voorstel ${id} bestaat niet`);
    if (p.status !== "wacht") throw new Error(`voorstel ${id} wacht niet op akkoord (status: ${p.status})`);
    const limit = this.limitReached();
    if (limit) throw new Error(limit);
    const res = this.db
      .prepare(
        "UPDATE proposals SET status = 'bezig', approval_text = ?, decided_at = ? WHERE id = ? AND status = 'wacht' AND expires_at > ?",
      )
      .run(words.slice(0, 500), now(), id, now());
    if (res.changes !== 1) throw new Error(`voorstel ${id} wacht niet meer op akkoord`);
    return this.get(id)!;
  }

  finish(id: string, result: { sentId: string } | { error: string; unknown?: boolean; messageId?: string }): Proposal {
    // messageId: it left under this id, but how it ended is not certain.
    if ("sentId" in result) {
      this.db.prepare("UPDATE proposals SET status = 'verstuurd', sent_id = ? WHERE id = ?").run(result.sentId, id);
    } else {
      this.db
        .prepare("UPDATE proposals SET status = ?, error = ?, sent_id = ? WHERE id = ?")
        .run(result.unknown ? "onbekend" : "mislukt", result.error.slice(0, 500), result.messageId ?? null, id);
    }
    return this.get(id)!;
  }

  withdraw(id: string): Proposal {
    const res = this.db
      .prepare("UPDATE proposals SET status = 'ingetrokken', decided_at = ? WHERE id = ? AND status = 'wacht'")
      .run(now(), id);
    const p = this.get(id);
    if (!p) throw new Error(`voorstel ${id} bestaat niet`);
    if (res.changes !== 1) throw new Error(`voorstel ${id} wacht niet op akkoord (status: ${p.status})`);
    return p;
  }

  waiting(): Proposal[] {
    this.expire();
    return this.db.prepare("SELECT * FROM proposals WHERE status = 'wacht' ORDER BY created_at").all() as Proposal[];
  }
}
