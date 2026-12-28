import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileOpen, fileSeal } from "./vaultcrypto.ts";

/**
 * Files to send, from the gateway's upload service (`uploads` on the Bifrost gateway). The AI client asks
 * `uploads.link_maken(doel="whatsapp", ...)` for a one-time link, puts the file there with curl and hands the
 * upload_id to stuur_bericht. We fetch it right away on the internal network and keep it in DATA_DIR/outgoing
 * until the proposal is sent, withdrawn or lapses, so the upload service's own one-hour life does not matter.
 */

export const MAX_BYTES = 16 * 1024 * 1024;

/** What stuur_bericht keeps with a proposal. */
export type Outgoing = {
  upload_id: string;
  file: string; // name inside DATA_DIR/outgoing
  name: string;
  mime: string;
  soort: string; // the upload service's kind: pdf, jpg, png, gif, webp, mp4, m4a, ogg, mp3, zip, text
  bytes: number;
  sha256: string;
};

/** An upload in memory, not kept anywhere. sha256 is what the upload service says. */
export type Fetched = Omit<Outgoing, "file"> & { data: Buffer };

/** How WhatsApp gets the file: as a photo, a video, an audio file or a document. */
export function sendAs(soort: string): "image" | "video" | "audio" | "document" {
  if (["jpg", "png", "webp", "gif"].includes(soort)) return "image";
  if (soort === "mp4") return "video";
  if (["ogg", "mp3", "m4a"].includes(soort)) return "audio";
  return "document";
}

const OFFICE: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  mov: "video/quicktime",
};

/** The upload service names a docx "application/zip" (it reads bytes); the phone wants the real type. */
export function mimeFor(name: string, mime: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  return OFFICE[ext] ?? mime;
}

export class Uploads {
  readonly url: string;
  readonly token: string;
  readonly dir: string;
  private readonly fetchImpl: typeof fetch;
  /** With a vault: files waiting to be sent are sealed like the media files. */
  private readonly key: Buffer | null;

  constructor(opts: { url: string; token: string; dataDir: string; fetchImpl?: typeof fetch; key?: Buffer | null }) {
    this.key = opts.key ?? null;
    this.url = opts.url.replace(/\/+$/, "");
    this.token = opts.token;
    this.dir = path.join(opts.dataDir, "outgoing");
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get enabled(): boolean {
    return Boolean(this.url && this.token);
  }

  /** Fetches upload `id` and keeps it for a proposal. Throws with a text the client can act on. */
  async take(id: string): Promise<Outgoing> {
    const { data, ...rest } = await this.fetch(id);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = `${randomBytes(8).toString("hex")}.bin`;
    writeFileSync(path.join(this.dir, file), fileSeal(this.key, data), { mode: 0o600 });
    return { ...rest, file };
  }

  /** Fetches upload `id` into memory only. Asking twice is fine: the upload service keeps it for an hour. */
  async fetch(id: string): Promise<Fetched> {
    const clean = id.trim();
    if (!/^up_[A-Za-z0-9_-]{6,32}$/.test(clean)) throw new Error(`${clean} is geen upload_id: dat begint met up_ en komt uit uploads.link_maken`);
    if (!this.enabled) throw new Error("deze server heeft geen uploaddienst (WA_UPLOADS_URL en WA_UPLOADS_TOKEN ontbreken)");
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url}/files/${clean}`, {
        headers: { authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new Error(`de uploaddienst is niet bereikbaar: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).trim();
      throw new Error(text || `de uploaddienst gaf ${res.status} voor ${clean}`);
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_BYTES) throw new Error("het bestand is groter dan 16 MB");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error("het bestand is groter dan 16 MB");
    const name = decodeURIComponent(res.headers.get("x-upload-naam") ?? "").trim();
    const soort = (res.headers.get("x-upload-soort") ?? "").trim();
    if (!name || !soort) throw new Error("de uploaddienst gaf geen naam of soort mee");
    return {
      upload_id: clean,
      data: buf,
      name,
      mime: mimeFor(name, res.headers.get("content-type") ?? "application/octet-stream"),
      soort,
      bytes: buf.length,
      sha256: res.headers.get("x-upload-sha256") ?? "",
    };
  }

  read(file: string): Buffer {
    return fileOpen(this.key, readFileSync(path.join(this.dir, path.basename(file))));
  }

  remove(file: string | null | undefined): void {
    if (file) rmSync(path.join(this.dir, path.basename(file)), { force: true });
  }

  /** Deletes every kept file that no waiting or busy proposal needs any more. */
  sweep(keep: Set<string>): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const n of names) if (!keep.has(n)) rmSync(path.join(this.dir, n), { force: true });
  }
}
