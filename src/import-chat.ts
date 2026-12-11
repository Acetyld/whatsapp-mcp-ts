/**
 * Import a WhatsApp chat export (iPhone "Exporteer chat", or WhatsApp Web "Chat exporteren", unzipped)
 * into one stored chat, for the history from before this device was linked. A WhatsApp Web export
 * is text only: photos, videos and documents show as "<afbeelding weggelaten>" and are stored as
 * that kind of message without a file. Runs next to the server, in the same container:
 *
 *   node src/import-chat.ts --dir /data/import-x --chat 1203...@g.us --names /data/import-x/names.json [--dry]
 *
 * names.json maps every sender name in the export to "me" or a jid ("316...@s.whatsapp.net").
 * Imported messages get ids "import-<hash>", so running it twice adds nothing, and the retention
 * prune leaves them alone. Photos, voice messages and videos are copied into the media folder (and
 * expire like other files); the running server transcribes the voice messages. Other attachments
 * are stored as a document with their file name only. Group events (added, left)
 * are skipped. Times are read in the container's time zone (Europe/Amsterdam).
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MessageKind, ParsedMessage } from "./parse.ts";
import type { Store } from "./store.ts";
import { fileSeal } from "./vaultcrypto.ts";

export type ExportMessage = {
  /** No text and no attachment: something the export cannot show (a contact card, a sticker). */
  empty?: boolean;
  ts: number;
  sender: string;
  text: string | null;
  attachment: string | null;
  /** WhatsApp Web export: the kind of media that was left out (afbeelding, video, document, ...). */
  omitted?: string | null;
  deleted: boolean;
  edited: boolean;
  /** A group event or the encryption notice: not a message. */
  system: boolean;
};

const HEADER =
  /^\u200e?\[(\d{1,2})\/(\d{1,2})\/(\d{2,4}), (\d{1,2}):(\d{2}):(\d{2})(?:[\s\u202f]?([AP]M))?\] ([^:]+):(?: ([\s\S]*))?$/;
/** WhatsApp Web writes group events as "[time] - text", without a sender. */
const SYSTEM_LINE = /^\u200e?\[\d{1,2}\/\d{1,2}\/\d{2,4}, \d{1,2}:\d{2}:\d{2}(?:[\s\u202f]?[AP]M)?\] - /;
const OMITTED = /\u200e?<(afbeelding|video|document|audio|sticker|GIF|album chatbericht)(?: weggelaten)?>\s*/;
const ATTACHMENT = /\u200e?<bijgevoegd: ([^>]+)>/;
const EDITED = /\s*\u200e?<Dit bericht is bewerkt\.?>\s*$/;
const DELETED = /^\u200e?(Je hebt dit bericht verwijderd|Je hebt dit bericht als beheerder verwijderd|Dit bericht is verwijderd|Dit bericht is door een beheerder verwijderd|Dit chatbericht is verwijderd)\.?$/;

/** Drop the invisible marks WhatsApp puts around mentions and system text. */
function clean(text: string): string {
  return text.replace(/[\u200e\u2060\u2068\u2069]/g, "").replace(/\u00a0/g, " ").trim();
}

/** The export's dates are M/D/YY in local time. */
function toEpoch(m: RegExpMatchArray): number {
  const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
  let hour = Number(m[4]);
  if (m[7] === "PM" && hour < 12) hour += 12;
  if (m[7] === "AM" && hour === 12) hour = 0;
  const d = new Date(year, Number(m[1]) - 1, Number(m[2]), hour, Number(m[5]), Number(m[6]));
  return Math.floor(d.getTime() / 1000);
}

export function parseExport(text: string, groupName?: string): ExportMessage[] {
  const out: ExportMessage[] = [];
  let cur: { m: RegExpMatchArray; body: string } | null = null;
  const flush = () => {
    if (!cur) return;
    // "~ Name" is how the export shows someone who is not in the phone's contacts.
    const sender = clean(cur.m[8]!).replace(/^~\s*/, "");
    let body = cur.body;
    const deleted = DELETED.test(body.trim());
    const edited = EDITED.test(body);
    body = body.replace(EDITED, "");
    const att = body.match(ATTACHMENT);
    if (att) body = body.replace(ATTACHMENT, "");
    const om = att ? null : body.match(OMITTED);
    if (om) body = body.replace(OMITTED, "");
    const system = !att && !om && !deleted && (body.startsWith("\u200e") || (groupName !== undefined && sender === groupName));
    const t = clean(body);
    out.push({
      ts: toEpoch(cur.m),
      sender,
      text: deleted ? null : t || null,
      attachment: att ? att[1]!.trim() : null,
      omitted: om ? om[1]! : null,
      deleted,
      edited,
      system,
      empty: !deleted && !att && !om && !t,
    });
    cur = null;
  };
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (SYSTEM_LINE.test(line)) {
      flush();
      continue;
    }
    const m = line.match(HEADER);
    if (m) {
      flush();
      cur = { m, body: m[9] ?? "" };
    } else if (cur) {
      cur.body += `\n${line}`;
    }
  }
  flush();
  return out;
}

const IMAGE_EXT: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const VOICE_EXT: Record<string, string> = { opus: "audio/ogg", ogg: "audio/ogg", m4a: "audio/mp4", mp3: "audio/mpeg", aac: "audio/aac", amr: "audio/amr" };
const VIDEO_EXT: Record<string, string> = { mp4: "video/mp4", mov: "video/quicktime", "3gp": "video/3gpp" };
const DOC_MIME: Record<string, string> = {
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  csv: "text/csv",
};

/** media: the attachment file to store with the message (photo, voice message or video), else null. */
export type Planned = { p: ParsedMessage; deleted: boolean; edited: boolean; media: string | null };

/** Turn export messages into stored messages. Throws on a sender name the map does not know. */
export function plan(msgs: ExportMessage[], chatJid: string, names: Record<string, string>): Planned[] {
  const seen = new Map<string, number>();
  const unknown = new Set<string>();
  const out: Planned[] = [];
  for (const e of msgs) {
    if (e.system) continue;
    const who = names[e.sender];
    if (!who) {
      unknown.add(e.sender);
      continue;
    }
    const fromMe = who === "me";
    const base = `${chatJid}|${e.ts}|${e.sender}|${e.text ?? ""}|${e.attachment ?? ""}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const id = `import-${createHash("sha1").update(`${base}|${n}`).digest("hex").slice(0, 20)}`;
    const ext = e.attachment ? path.extname(e.attachment).slice(1).toLowerCase() : "";
    const mediaKind: MessageKind | null = !e.attachment
      ? null
      : IMAGE_EXT[ext]
        ? "image"
        : VOICE_EXT[ext]
          ? "voice"
          : VIDEO_EXT[ext]
            ? "video"
            : null;
    const omittedKind: MessageKind | null = !e.omitted
      ? null
      : e.omitted === "afbeelding" || e.omitted === "album chatbericht"
        ? "image"
        : e.omitted === "video" || e.omitted === "GIF"
          ? "video"
          : e.omitted === "audio"
            ? "audio"
            : e.omitted === "sticker"
              ? "sticker"
              : "document";
    const kind: MessageKind = e.attachment ? (mediaKind ?? "document") : omittedKind ?? (e.empty ? "other" : "text");
    out.push({
      p: {
        type: "message",
        id,
        fromMe,
        chatJid,
        chatAlt: null,
        senderJid: fromMe ? null : who,
        senderAlt: null,
        pushName: null,
        ts: e.ts,
        kind,
        text: e.text,
        mediaType: e.attachment
          ? (IMAGE_EXT[ext] ?? VOICE_EXT[ext] ?? VIDEO_EXT[ext] ?? DOC_MIME[ext] ?? "application/octet-stream")
          : null,
        fileName: e.attachment && !mediaKind ? e.attachment : null,
        quotedId: null,
      },
      deleted: e.deleted,
      edited: e.edited,
      media: mediaKind ? e.attachment : null,
    });
  }
  if (unknown.size) throw new Error(`onbekende afzenders, zet ze in names.json: ${[...unknown].join(", ")}`);
  return out;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export type ImportArgs = { dir: string; chat: string; names: string; dry?: boolean; voiceMax?: string };

/**
 * Imports one chat export into an open store. `fileKey` seals the copied media when there is a vault.
 * Returns the summary the command prints.
 */
export function runImport(store: Store, dataDir: string, fileKey: Buffer | null, a: ImportArgs): Record<string, unknown> {
  const { dir, chat } = a;
  const namesFile = a.names;
  const dry = Boolean(a.dry);
  const voiceMaxArg = a.voiceMax;
  const groupName = (store.db.prepare("SELECT name FROM chats WHERE jid = ?").get(chat) as { name?: string } | undefined)?.name;
  const msgs = parseExport(readFileSync(path.join(dir, existsSync(path.join(dir, "_chat.txt")) ? "_chat.txt" : "chat.txt"), "utf8"), groupName ?? undefined);
  const all = plan(msgs, chat, JSON.parse(readFileSync(namesFile, "utf8")) as Record<string, string>);
  // What the server stored itself (since linking) wins: skip the export from the first such message on.
  const firstLive = (
    store.db
      .prepare("SELECT min(ts) AS ts FROM messages WHERE chat_jid = ? AND id NOT LIKE 'import-%'")
      .get(chat) as { ts: number | null }
  ).ts;
  const planned = firstLive === null ? all : all.filter((x) => x.p.ts < firstLive);
  // Guard: a long chat can hold thousands of voice messages, days of CPU to transcribe. Above
  // VOICE_LIMIT the import refuses until --voice-max says how many (the newest) to transcribe;
  // the rest are stored as overgeslagen and can be transcribed one by one with media_ophalen.
  const VOICE_LIMIT = 500;
  const voices = planned.filter((x) => x.p.kind === "voice" && x.media && !x.deleted);
  if (voiceMaxArg === undefined && voices.length > VOICE_LIMIT) {
    throw new Error(
      `${voices.length} spraakberichten, meer dan ${VOICE_LIMIT}: geef --voice-max <aantal> (de nieuwste worden getranscribeerd, de rest overgeslagen; ongeveer 10 s per bericht)`,
    );
  }
  const voiceMax = voiceMaxArg === undefined ? voices.length : Math.max(0, Number(voiceMaxArg) || 0);
  const transcribeIds = new Set(voices.slice(Math.max(0, voices.length - voiceMax)).map((x) => x.p.id));
  const missing = planned.filter((x) => x.media && !existsSync(path.join(dir, x.media))).length;
  const summary = {
    in_export: msgs.length,
    overgeslagen_systeem: msgs.filter((m) => m.system).length,
    te_importeren: planned.length,
    overgeslagen_al_opgeslagen: all.length - planned.length,
    eerste_eigen_bericht: firstLive === null ? null : new Date(firstLive * 1000).toLocaleString("nl-NL"),
    van_mij: planned.filter((x) => x.p.fromMe).length,
    fotos: planned.filter((x) => x.p.kind === "image").length,
    spraakberichten: planned.filter((x) => x.p.kind === "voice").length,
    videos: planned.filter((x) => x.p.kind === "video").length,
    bestanden_ontbreken: missing,
    spraak_transcriberen: transcribeIds.size,
    spraak_overslaan: voices.length - transcribeIds.size,
    documenten: planned.filter((x) => x.p.kind === "document").length,
    verwijderd: planned.filter((x) => x.deleted).length,
    bewerkt: planned.filter((x) => x.edited).length,
    eerste: planned.length ? new Date(planned[0]!.p.ts * 1000).toLocaleString("nl-NL") : null,
    laatste: planned.length ? new Date(planned.at(-1)!.p.ts * 1000).toLocaleString("nl-NL") : null,
  };
  if (dry) return { dry: true, ...summary };
  const mediaDir = path.join(dataDir, "media");
  mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  let added = 0;
  let stored = 0;
  const now = Math.floor(Date.now() / 1000);
  store.db.transaction(() => {
    for (const x of planned) {
      if (!store.saveMessage(x.p, null)) continue;
      added++;
      if (x.edited) store.db.prepare("UPDATE messages SET edited_at = ? WHERE id = ?").run(x.p.ts, x.p.id);
      if (x.deleted) store.applyRevoke(x.p.id, x.p.ts);
      if (x.media && !x.deleted) {
        const src = path.join(dir, x.media);
        if (!existsSync(src)) continue;
        const file = `${x.p.id}${x.p.fromMe ? "-me" : ""}${path.extname(x.media).toLowerCase()}`;
        if (fileKey) writeFileSync(path.join(mediaDir, file), fileSeal(fileKey, readFileSync(src)), { mode: 0o600 });
        else copyFileSync(src, path.join(mediaDir, file));
        chmodSync(path.join(mediaDir, file), 0o600);
        store.db
          .prepare(
            `INSERT INTO media(message_id, from_me, file, mime, bytes, created_at, tr_state) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(message_id, from_me) DO NOTHING`,
          )
          // Voice messages wait for the running server, which transcribes 'wacht' rows at start and every 10 minutes.
          .run(
            x.p.id,
            x.p.fromMe ? 1 : 0,
            file,
            x.p.mediaType,
            statSync(src).size,
            now,
            x.p.kind === "voice" ? (transcribeIds.has(x.p.id) ? "wacht" : "overgeslagen") : null,
          );
        stored++;
      }
    }
  })();
  return { ...summary, toegevoegd: added, bestanden_opgeslagen: stored };
}

async function main(): Promise<void> {
  const dir = arg("dir");
  const chat = arg("chat");
  const names = arg("names");
  if (!dir || !chat || !names) throw new Error("gebruik: --dir <map> --chat <jid> --names <names.json> [--dry]");
  const args: ImportArgs = { dir, chat, names, dry: process.argv.includes("--dry"), voiceMax: arg("voice-max") };
  const dataDir = process.env.DATA_DIR ?? "/data";
  const { Vault } = await import("./vault.ts");
  if (Vault.load(dataDir)?.mode === "actief") {
    // The database is encrypted: only the running server can open it, and only inside an open window.
    const { localCall } = await import("./vault-cli.ts");
    const r = await localCall("POST", "/vault/import", args);
    if (r.ok === false) throw new Error(String(r.error));
    console.log(JSON.stringify(r));
    return;
  }
  const { openDb } = await import("./db.ts");
  const { Store } = await import("./store.ts");
  console.log(JSON.stringify(runImport(new Store(openDb(dataDir)), dataDir, null, args)));
}



if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
