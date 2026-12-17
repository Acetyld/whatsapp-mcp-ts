import { downloadMediaMessage, normalizeMessageContent, proto, type WAMessage } from "baileys";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";
import { parseMessage, toSeconds, type ParsedMessage } from "./parse.ts";
import type { MessageRow, Store } from "./store.ts";
import { fileOpen, fileSeal } from "./vaultcrypto.ts";

/**
 * Photos, voice messages, videos and documents: downloaded when they arrive (the links expire), kept for
 * the media retention period, and voice messages are transcribed so the words end up in the message text
 * and in search. A document that came in before documents were stored is downloaded when it is asked for.
 *
 * Downloading is a plain fetch from WhatsApp's media server. It sends no read receipt: blue ticks
 * only come from Baileys' readMessages, which this server never calls.
 */

export type MediaKind = "image" | "voice" | "video" | "document";

const FALLBACK: Record<MediaKind, { ext: string; mime: string }> = {
  image: { ext: "jpg", mime: "image/jpeg" },
  voice: { ext: "ogg", mime: "audio/ogg" },
  video: { ext: "mp4", mime: "video/mp4" },
  document: { ext: "bin", mime: "application/octet-stream" },
};

export type MediaRow = {
  message_id: string;
  from_me: number;
  file: string;
  mime: string | null;
  bytes: number;
  created_at: number;
  tr_state: string | null;
  tr_attempts: number;
  tr_error: string | null;
};

/**
 * What the transcription of a voice message can be: wacht, klaar, leeg (no speech), mislukt, uit,
 * te_lang, or overgeslagen (left out on purpose, for example old history: transcribeNow does it).
 */
export const MAX_TRANSCRIBE_ATTEMPTS = 5;

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "video/quicktime": "mov",
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/zip": "zip",
  "text/plain": "txt",
  "text/csv": "csv",
};

function baseMime(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0]!.trim().toLowerCase();
}

/** The extension of a stored file: from the mime type, for a document else from its name (letters and digits only). */
export function extFor(mime: string | null | undefined, kind: MediaKind, fileName?: string | null): string {
  const known = EXT[baseMime(mime)];
  if (known) return known;
  if (kind === "document") {
    const fromName = /\.([A-Za-z0-9]{1,8})$/.exec(fileName ?? "")?.[1]?.toLowerCase();
    if (fromName) return fromName;
  }
  return FALLBACK[kind].ext;
}

/** The mime type to hand to a client: WhatsApp says "audio/ogg; codecs=opus", clients want "audio/ogg". */
export function cleanMime(mime: string | null | undefined, kind: MediaKind): string {
  return baseMime(mime) || FALLBACK[kind].mime;
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "x";
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

export type MediaPlan = { kind: MediaKind; mime: string | null; declaredBytes: number; seconds: number; fileName?: string | null };

/** What a download attempt ended in. */
export type FetchResult = "opgeslagen" | "te_groot" | "download_mislukt" | "gestopt";

/** The kind of stored file a message kind maps to: audio files are handled as voice, gifs as video. */
export function mediaKindOf(kind: string): MediaKind | null {
  if (kind === "image") return "image";
  if (kind === "voice" || kind === "audio") return "voice";
  if (kind === "video" || kind === "gif") return "video";
  if (kind === "document") return "document";
  return null;
}

/** Is this a photo, voice message, audio file, video or document we want to keep? */
export function mediaPlan(p: ParsedMessage, msg: WAMessage): MediaPlan | null {
  const kind = mediaKindOf(p.kind);
  if (!kind) return null;
  const content = normalizeMessageContent(msg.message);
  if (kind === "video") {
    const v = content?.videoMessage ?? content?.ptvMessage;
    if (!v) return null;
    return { kind: "video", mime: v.mimetype ?? null, declaredBytes: toSeconds(v.fileLength), seconds: v.seconds ?? 0 };
  }
  if (kind === "document") {
    // normalizeMessageContent has already unwrapped documentWithCaptionMessage.
    const d = content?.documentMessage;
    if (!d) return null;
    return { kind: "document", mime: d.mimetype ?? null, declaredBytes: toSeconds(d.fileLength), seconds: 0, fileName: d.fileName || d.title || null };
  }
  if (p.kind === "image") {
    const m = content?.imageMessage;
    if (!m) return null;
    return { kind: "image", mime: m.mimetype ?? null, declaredBytes: toSeconds(m.fileLength), seconds: 0 };
  }
  const m = content?.audioMessage;
  if (!m) return null;
  return { kind: "voice", mime: m.mimetype ?? null, declaredBytes: toSeconds(m.fileLength), seconds: m.seconds ?? 0 };
}

export function transcribeEndpoint(base: string): string {
  return /\/audio\/transcriptions$/.test(base) ? base : `${base}/audio/transcriptions`;
}

type Download = (msg: WAMessage) => Promise<Buffer>;
/** Asks one of our own devices (the phone) to upload an expired file again; resolves with the refreshed message. */
type Reupload = (msg: WAMessage) => Promise<WAMessage>;

/** Media server answers that mean the link expired or the file is gone from WhatsApp's servers. */
const REUPLOAD_STATUS = [403, 404, 410];
const REUPLOAD_TIMEOUT_MS = 60_000;

export class MediaStore {
  readonly dir: string;
  private readonly cfg: Config;
  private readonly store: Store;
  private readonly log: Logger;
  private readonly download: Download;
  private reupload: Reupload | null = null;
  private readonly fetchImpl: typeof fetch;
  private queue: Promise<void> = Promise.resolve();
  /** Transcriptions run in their own queue: a slow CPU transcriber must not hold up downloads, whose links expire. */
  private trQueue: Promise<void> = Promise.resolve();
  /** With a vault: the key the files are sealed with. Null without one (files stay as they are). */
  private readonly key: Buffer | null;
  /** Set when the vault locks: queued work is dropped, running work stops at its next step. */
  private stopped = false;

  constructor(
    cfg: Config,
    store: Store,
    log: Logger,
    deps: { download?: Download; fetchImpl?: typeof fetch; key?: Buffer | null } = {},
  ) {
    this.key = deps.key ?? null;
    this.cfg = cfg;
    this.store = store;
    this.log = log;
    this.dir = path.join(cfg.dataDir, "media");
    // An expired link (403, 404 or 410) asks our own phone to upload the file again, as WhatsApp Web
    // does: the media retry receipt goes to our own account, never to the sender.
    this.download = deps.download ?? ((msg) => this.downloadWithReupload(msg));
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /** Set by main.ts once the socket exists: lets expired links be fetched again through the phone. */
  setReupload(fn: Reupload | null): void {
    this.reupload = fn;
  }

  private async downloadWithReupload(msg: WAMessage): Promise<Buffer> {
    try {
      return await downloadMediaMessage(msg, "buffer", {});
    } catch (err) {
      const status = (err as { output?: { statusCode?: number } })?.output?.statusCode;
      if (!this.reupload || !status || !REUPLOAD_STATUS.includes(status)) throw err;
      this.log.info({ statusCode: status }, "media link expired, asking the phone to upload it again");
      // Baileys waits for the phone's answer without a time limit: a phone that stays silent must not
      // hold up the download queue.
      let timer: NodeJS.Timeout | undefined;
      const fresh = await Promise.race([
        this.reupload(msg),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("media re-upload timed out")), REUPLOAD_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      return downloadMediaMessage(fresh, "buffer", {});
    }
  }

  get transcribing(): boolean {
    return Boolean(this.cfg.transcribeUrl);
  }

  private get db() {
    return this.store.db;
  }

  /** The vault locks: nothing queued may touch the database or the key after this. */
  stop(): void {
    this.stopped = true;
  }

  private enqueue(job: () => Promise<void>): void {
    this.queue = this.queue.then(() => (this.stopped ? undefined : job())).catch((err: Error) => {
      if (this.stopped) return;
      this.log.error({ error: err?.name ?? "Error" }, "media job failed");
    });
  }

  private enqueueTranscription(row: MediaRow): void {
    this.trQueue = this.trQueue
      .then(() => (this.stopped ? undefined : this.transcribeOne(row)))
      .catch((err: Error) => {
        if (this.stopped) return;
        this.log.error({ error: err?.name ?? "Error" }, "transcription job failed");
      });
  }

  /** Resolves when everything queued so far is done, transcriptions included. */
  async idle(): Promise<void> {
    await this.queue;
    await this.trQueue;
  }

  /** Called for every newly stored message. Never throws and never blocks the message loop. */
  handle(p: ParsedMessage, msg: WAMessage, opts: { transcribe?: boolean } = {}): void {
    if (!this.cfg.mediaEnabled) return;
    const plan = mediaPlan(p, msg);
    if (!plan) return;
    this.enqueue(async () => {
      await this.fetchOne(p, msg, plan, opts.transcribe ?? true);
    });
  }

  /**
   * Transcribe one stored voice message now, also one that was skipped on purpose (overgeslagen).
   * Returns the state it is in afterwards.
   */
  transcribeNow(messageId: string, fromMe: number): string {
    if (!this.transcribing) throw new Error("transcriptie staat uit op deze server");
    const row = this.getRow(messageId, fromMe);
    if (!row || row.tr_state === null) throw new Error("geen spraakbericht met een bewaard bestand");
    if (row.tr_state === "klaar") return "klaar";
    if (!existsSync(path.join(this.dir, path.basename(row.file)))) throw new Error("het audiobestand is niet meer bewaard");
    this.db.prepare("UPDATE media SET tr_state = 'wacht', tr_attempts = 0 WHERE message_id = ? AND from_me = ?").run(messageId, fromMe);
    this.enqueueTranscription({ ...row, tr_state: "wacht", tr_attempts: 0 });
    return "wacht";
  }

  /** Voice messages of one chat that were skipped on purpose and still have their file. */
  skippedVoice(chatJid: string): MediaRow[] {
    return (
      this.db
        .prepare(
          `SELECT x.* FROM media x JOIN messages m ON m.id = x.message_id AND m.from_me = x.from_me
           WHERE m.chat_jid = ? AND x.tr_state = 'overgeslagen' AND m.deleted_at IS NULL ORDER BY m.ts DESC`,
        )
        .all(chatJid) as MediaRow[]
    ).filter((r) => existsSync(path.join(this.dir, path.basename(r.file))));
  }

  /** Queue skipped voice messages of a chat for transcription (newest first). Returns how many. */
  transcribeSkipped(chatJid: string, max: number): number {
    if (!this.transcribing) throw new Error("transcriptie staat uit op deze server");
    const rows = this.skippedVoice(chatJid).slice(0, max);
    for (const r of rows) {
      this.db.prepare("UPDATE media SET tr_state = 'wacht', tr_attempts = 0 WHERE message_id = ? AND from_me = ?").run(r.message_id, r.from_me);
      this.enqueueTranscription({ ...r, tr_state: "wacht", tr_attempts: 0 });
    }
    return rows.length;
  }

  /** Voice messages waiting for a transcription: a guard against queueing a whole archive. */
  pendingTranscriptions(): number {
    return (this.db.prepare("SELECT count(*) AS n FROM media WHERE tr_state = 'wacht'").get() as { n: number }).n;
  }

  private limitFor(kind: MediaKind): number {
    if (kind === "image") return this.cfg.mediaImageMaxBytes;
    if (kind === "video") return this.cfg.mediaVideoMaxBytes;
    if (kind === "document") return this.cfg.mediaDocumentMaxBytes;
    return this.cfg.mediaVoiceMaxBytes;
  }

  private async fetchOne(p: ParsedMessage, msg: WAMessage, plan: MediaPlan, transcribe: boolean): Promise<FetchResult> {
    const limit = this.limitFor(plan.kind);
    if (plan.declaredBytes > limit) {
      this.log.info({ kind: plan.kind, bytes: plan.declaredBytes }, "media skipped, too large");
      return "te_groot";
    }
    let buf: Buffer;
    try {
      buf = await this.download(msg);
    } catch (err) {
      const e = err as { name?: string; output?: { statusCode?: number } };
      this.log.warn({ kind: plan.kind, error: e?.name ?? "Error", statusCode: e?.output?.statusCode }, "media download failed");
      return "download_mislukt";
    }
    if (this.stopped) return "gestopt";
    if (buf.length > limit) {
      this.log.info({ kind: plan.kind, bytes: buf.length }, "media skipped, too large");
      return "te_groot";
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = `${safeName(p.id)}${p.fromMe ? "-me" : ""}.${extFor(plan.mime, plan.kind, plan.fileName)}`;
    writeFileSync(path.join(this.dir, file), fileSeal(this.key, buf), { mode: 0o600 });
    let state: string | null = null;
    if (plan.kind === "voice") {
      if (!transcribe) state = "overgeslagen";
      else if (!this.transcribing) state = "uit";
      else if (plan.seconds > this.cfg.transcribeMaxSeconds) state = "te_lang";
      else state = "wacht";
    }
    this.db
      .prepare(
        `INSERT INTO media(message_id, from_me, file, mime, bytes, created_at, tr_state) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id, from_me) DO NOTHING`,
      )
      .run(p.id, p.fromMe ? 1 : 0, file, plan.mime, buf.length, now(), state);
    this.log.info({ kind: plan.kind, bytes: buf.length }, "media stored");
    if (state === "wacht") {
      const row = this.getRow(p.id, p.fromMe ? 1 : 0);
      if (row) this.enqueueTranscription(row);
    }
    return "opgeslagen";
  }

  /**
   * Download the file of one stored message now, for a document that came in before documents were
   * stored (or while the vault was locked). An expired link is asked again from the phone. Returns
   * what happened; a file that is already stored counts as stored.
   */
  async fetchNow(messageId: string): Promise<FetchResult> {
    const message = this.store.getMessageRow(messageId);
    if (!message || message.deleted_at) return "download_mislukt";
    if (this.getRow(message.id, message.from_me)) return "opgeslagen";
    if (!this.cfg.mediaEnabled) return "download_mislukt";
    const msg = this.store.getWAMessage(message.id);
    if (!msg) return "download_mislukt";
    const p = parseMessage(msg);
    if (p.type !== "message") return "download_mislukt";
    const plan = mediaPlan(p, msg);
    if (!plan) return "download_mislukt";
    return this.fetchOne(p, msg, plan, false);
  }

  getRow(id: string, fromMe: number): MediaRow | null {
    return (
      (this.db.prepare("SELECT * FROM media WHERE message_id = ? AND from_me = ?").get(id, fromMe) as MediaRow | undefined) ?? null
    );
  }

  private async transcribeOne(row: MediaRow): Promise<void> {
    if (!this.transcribing) return;
    this.db
      .prepare("UPDATE media SET tr_attempts = tr_attempts + 1 WHERE message_id = ? AND from_me = ?")
      .run(row.message_id, row.from_me);
    const fail = (reason: string) => {
      this.db
        .prepare("UPDATE media SET tr_state = 'mislukt', tr_error = ? WHERE message_id = ? AND from_me = ?")
        .run(reason, row.message_id, row.from_me);
      this.log.warn({ reason, attempt: row.tr_attempts + 1 }, "transcription failed");
    };
    let bytes: Buffer;
    try {
      bytes = fileOpen(this.key, readFileSync(path.join(this.dir, path.basename(row.file))));
    } catch {
      fail("bestand ontbreekt");
      return;
    }
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)], { type: cleanMime(row.mime, "voice") }), `voice.${extFor(row.mime, "voice")}`);
    form.append("model", this.cfg.transcribeModel);
    form.append("response_format", "json");
    if (this.cfg.transcribeLanguage) form.append("language", this.cfg.transcribeLanguage);
    let text: string;
    try {
      const res = await this.fetchImpl(transcribeEndpoint(this.cfg.transcribeUrl), {
        method: "POST",
        headers: this.cfg.transcribeToken ? { authorization: `Bearer ${this.cfg.transcribeToken}` } : {},
        body: form,
        signal: AbortSignal.timeout(this.cfg.transcribeTimeoutSeconds * 1000),
      });
      if (!res.ok) {
        fail(`HTTP ${res.status}`);
        return;
      }
      const json = (await res.json()) as { text?: unknown };
      if (typeof json.text !== "string") {
        fail("onverwacht antwoord");
        return;
      }
      text = json.text.trim();
    } catch (err) {
      if (this.stopped) return;
      const name = (err as Error)?.name;
      fail(name === "TimeoutError" || name === "AbortError" ? "time-out" : "niet bereikbaar");
      return;
    }
    // The vault locked while the transcriber worked: the row stays 'wacht' and is done at the next unlock.
    if (this.stopped) return;
    this.db.transaction(() => {
      if (text) {
        this.db
          .prepare(
            "UPDATE messages SET text = ? WHERE id = ? AND from_me = ? AND deleted_at IS NULL AND kind IN ('voice', 'audio')",
          )
          .run(text, row.message_id, row.from_me);
      }
      this.db
        .prepare("UPDATE media SET tr_state = ?, tr_error = NULL WHERE message_id = ? AND from_me = ?")
        .run(text ? "klaar" : "leeg", row.message_id, row.from_me);
    })();
    this.log.info({ length: text.length }, "transcription stored");
  }

  /**
   * Messages from within the retention period whose file was never stored (they came in before media
   * was switched on, or the server was down): download them now from the stored message, and
   * transcribe voice and audio. Returns how many were queued. An expired link is asked again from the phone.
   */
  backfill(): number {
    if (!this.cfg.mediaEnabled) return 0;
    const cutoff = now() - this.cfg.mediaRetentionDays * 86400;
    const rows = this.db
      .prepare(
        `SELECT raw FROM messages m
         WHERE kind IN ('image', 'voice', 'audio', 'video', 'gif') AND deleted_at IS NULL AND raw IS NOT NULL AND ts >= ?
           AND NOT EXISTS (SELECT 1 FROM media x WHERE x.message_id = m.id AND x.from_me = m.from_me)
         ORDER BY ts`,
      )
      .all(cutoff) as { raw: Buffer }[];
    let queued = 0;
    for (const r of rows) {
      const msg = proto.WebMessageInfo.decode(r.raw) as WAMessage;
      const p = parseMessage(msg);
      if (p.type !== "message") continue;
      this.handle(p, msg);
      queued++;
    }
    return queued;
  }

  /** Voice messages whose transcription is still open: after a restart, a failure, or a newly set endpoint. */
  retryPending(): void {
    if (!this.transcribing) return;
    const rows = this.db
      .prepare(
        `SELECT * FROM media WHERE tr_state IN ('wacht', 'uit') OR (tr_state = 'mislukt' AND tr_attempts < ?)
         ORDER BY created_at`,
      )
      .all(MAX_TRANSCRIBE_ATTEMPTS) as MediaRow[];
    for (const row of rows) {
      if (!existsSync(path.join(this.dir, path.basename(row.file)))) continue;
      this.enqueueTranscription(row);
    }
  }

  /** A message was deleted for everyone: its file goes too. */
  remove(messageId: string): void {
    const rows = this.db.prepare("SELECT file FROM media WHERE message_id = ?").all(messageId) as { file: string }[];
    for (const r of rows) rmSync(path.join(this.dir, path.basename(r.file)), { force: true });
    this.db.prepare("DELETE FROM media WHERE message_id = ?").run(messageId);
  }

  /** Delete files past the retention period, files of vanished messages, and stray files. */
  prune(): { files: number } {
    const cutoff = now() - this.cfg.mediaRetentionDays * 86400;
    const old = this.db
      .prepare(
        `SELECT message_id, from_me, file FROM media
         WHERE created_at < ?
            OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = media.message_id AND m.from_me = media.from_me AND m.deleted_at IS NULL)`,
      )
      .all(cutoff) as { message_id: string; from_me: number; file: string }[];
    this.db.transaction(() => {
      for (const r of old) {
        rmSync(path.join(this.dir, path.basename(r.file)), { force: true });
        this.db.prepare("DELETE FROM media WHERE message_id = ? AND from_me = ?").run(r.message_id, r.from_me);
      }
    })();
    let files = old.length;
    if (existsSync(this.dir)) {
      const known = new Set((this.db.prepare("SELECT file FROM media").all() as { file: string }[]).map((r) => r.file));
      for (const f of readdirSync(this.dir)) {
        if (known.has(f)) continue;
        const full = path.join(this.dir, f);
        // A file that has no row yet may be one that is being written right now: leave young ones.
        if (Date.now() - statSync(full).mtimeMs < 3600_000) continue;
        rmSync(full, { force: true });
        files++;
      }
    }
    return { files };
  }

  /** The stored file of a message, with the message row. */
  read(messageId: string): { message: MessageRow; row: MediaRow; kind: MediaKind; bytes: Buffer } {
    const message = this.store.getMessageRow(messageId);
    if (!message) throw new Error(`bericht ${messageId} niet gevonden`);
    if (message.deleted_at) throw new Error("dit bericht is voor iedereen verwijderd");
    const kind = mediaKindOf(message.kind);
    if (!kind) {
      throw new Error(`dit bericht is geen foto, spraakbericht, audiobestand, video of document (soort: ${message.kind})`);
    }
    const row = this.getRow(message.id, message.from_me);
    if (!row) {
      throw new Error(
        kind === "voice" && message.text
          ? "het audiobestand is niet meer bewaard (ouder dan de bewaartermijn); de transcriptie staat in de tekst van het bericht"
          : kind === "document"
            ? "geen bestand bewaard: het document was te groot, kon niet worden gedownload (ook niet via de telefoon) of is ouder dan de bewaartermijn"
            : "geen bestand bewaard: het kwam binnen voordat foto's en spraakberichten werden opgeslagen, was te groot, kon niet worden gedownload of is ouder dan de bewaartermijn",
      );
    }
    let bytes: Buffer;
    try {
      bytes = fileOpen(this.key, readFileSync(path.join(this.dir, path.basename(row.file))));
    } catch {
      throw new Error("het bestand ontbreekt op de schijf");
    }
    return { message, row, kind, bytes };
  }

  stats() {
    const files = this.db.prepare("SELECT count(*) AS n, coalesce(sum(bytes), 0) AS bytes FROM media").get() as {
      n: number;
      bytes: number;
    };
    const by = this.db
      .prepare("SELECT tr_state AS s, count(*) AS n FROM media WHERE tr_state IS NOT NULL GROUP BY tr_state")
      .all() as { s: string; n: number }[];
    return {
      aan: this.cfg.mediaEnabled,
      bestanden: files.n,
      bytes: files.bytes,
      bewaartermijn_dagen: this.cfg.mediaRetentionDays,
      transcriptie: {
        aan: this.transcribing,
        model: this.transcribing ? this.cfg.transcribeModel : undefined,
        per_status: Object.fromEntries(by.map((r) => [r.s, r.n])),
      },
    };
  }
}
