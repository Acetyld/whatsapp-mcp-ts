import path from "node:path";

export type Config = {
  dataDir: string;
  port: number;
  bindHost: string;
  /** Host headers that may reach /mcp (DNS rebinding guard). Empty = any. */
  allowedHosts: string[];
  /** Bearer token Bifrost sends. Required. */
  token: string;
  /** Own number in international format, digits only; used for the pairing code. */
  ownNumber: string;
  retentionDays: number;
  sendMaxPerHour: number;
  approvalTtlMinutes: number;
  /** versturen (one step, the client asks the user): uit, eigen (only to the linked account itself, for testing) or alle. */
  directSend: "uit" | "eigen" | "alle";
  /** versturen_vrij: people (phone jids) the user lets the AI message without a prompt. */
  freePeople: string[];
  /** versturen_vrij: groups that may be messaged without a prompt while every other member is in freePeople. */
  freeGroups: string[];
  logLevel: string;
  baileysLogLevel: string;
  /** Mark the account unavailable after connecting, so the phone keeps its notifications. */
  presenceUnavailable: boolean;
  /** Alarm when nothing arrived for this many minutes while connected (0 = off). */
  silenceAlarmMinutes: number;
  /** Download photos and voice messages when they arrive (never sends a read receipt). */
  mediaEnabled: boolean;
  mediaImageMaxBytes: number;
  mediaVoiceMaxBytes: number;
  /** Videos are stored (not transcribed, not shown): larger ones are skipped. */
  mediaVideoMaxBytes: number;
  /** Documents (pdf, Word, ...) larger than this are not stored. */
  mediaDocumentMaxBytes: number;
  /** media_ophalen returns a stored document up to this size as a file; above it only its details. */
  mediaDocumentReturnMaxBytes: number;
  /** Downloaded files are deleted after this many days; the transcription stays with the message. */
  mediaRetentionDays: number;
  /** OpenAI-compatible speech-to-text endpoint (base URL such as http://whisper:8000/v1). Empty = no transcription. */
  transcribeUrl: string;
  transcribeModel: string;
  transcribeToken: string;
  /** ISO language hint for the transcription, empty = let the model detect it. */
  transcribeLanguage: string;
  transcribeTimeoutSeconds: number;
  /** Longer voice messages are stored but not transcribed. */
  transcribeMaxSeconds: number;
  /** The gateway's upload service (http://uploads:8090) and our token there; empty = no files to send. */
  uploadsUrl: string;
  uploadsToken: string;
  /** With an active vault: how long the messages stay open after an unlock. */
  vaultHours: number;
  /** Approval through the akkoord service: this server's own key and name. Null = those tools do not exist. */
  akkoord: { sleutel: string; doel: string } | null;
  /** Refuse every older way of sending that asks for approval. */
  akkoordAlleen: boolean;
  /** One group for the agents, open while the vault is locked (see groep.ts). Null = that endpoint does not exist. */
  groep: GroepConfig | null;
};

export type GroepConfig = {
  jid: string;
  /** Phone jid of the only other person in the group. */
  persoon: string;
  token: string;
  webhookUrl: string;
  webhookGeheim: string;
};

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

function directSendMode(raw: string | undefined): Config["directSend"] {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" ) return "eigen";
  if (v === "uit" || v === "eigen" || v === "alle") return v;
  throw new Error(`WA_DIRECT_SEND must be uit, eigen or alle, not "${raw}"`);
}

/** WA_FREE_PEOPLE: phone numbers or phone jids, comma-separated. */
export function freePeople(raw: string | undefined): string[] {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const v = part.trim().toLowerCase();
    if (!v) continue;
    const digits = (v.endsWith("@s.whatsapp.net") ? v.slice(0, -"@s.whatsapp.net".length) : v).replace(/[\s\-()+]/g, "");
    if (!/^\d{8,15}$/.test(digits)) throw new Error(`WA_FREE_PEOPLE: "${part.trim()}" is not a phone number or phone jid`);
    out.add(`${digits}@s.whatsapp.net`);
  }
  return [...out];
}

/** WA_FREE_GROUPS: group jids, comma-separated. */
export function freeGroups(raw: string | undefined): string[] {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const v = part.trim().toLowerCase();
    if (!v) continue;
    if (!/^[\d-]+@g\.us$/.test(v)) throw new Error(`WA_FREE_GROUPS: "${part.trim()}" is not a group jid`);
    out.add(v);
  }
  return [...out];
}

/**
 * AKKOORD_SLEUTEL, AKKOORD_DOEL and AKKOORD_ALLEEN. A mistake stops the server: a mistyped AKKOORD_ALLEEN
 * must not leave the old way open without anyone noticing.
 */
export function akkoordConfig(env: NodeJS.ProcessEnv): Pick<Config, "akkoord" | "akkoordAlleen"> {
  const sleutel = (env.AKKOORD_SLEUTEL ?? "").trim();
  const doel = (env.AKKOORD_DOEL ?? "").trim();
  if (sleutel && sleutel.length < 32) throw new Error("AKKOORD_SLEUTEL is shorter than 32 characters");
  if (sleutel && !doel) throw new Error("AKKOORD_DOEL is missing: with AKKOORD_SLEUTEL the server needs its own name");
  const only = (env.AKKOORD_ALLEEN ?? "").trim().toLowerCase();
  if (!["", "true", "false"].includes(only)) throw new Error("AKKOORD_ALLEEN must be true or false");
  return { akkoord: sleutel ? { sleutel, doel } : null, akkoordAlleen: only === "true" };
}

/** WA_GROEP_*: all five or none. Half a configuration stops the server instead of leaving a check out. */
export function groepConfig(env: NodeJS.ProcessEnv): GroepConfig | null {
  const names = ["WA_GROEP_JID", "WA_GROEP_PERSOON", "WA_GROEP_TOKEN", "WA_GROEP_WEBHOOK_URL", "WA_GROEP_WEBHOOK_SECRET"] as const;
  const [jid, persoon, token, webhookUrl, webhookGeheim] = names.map((n) => (env[n] ?? "").trim()) as [string, string, string, string, string];
  const missing = names.filter((n) => !(env[n] ?? "").trim());
  if (missing.length === names.length) return null;
  if (missing.length) throw new Error(`${missing.join(", ")} missing: set all WA_GROEP_ settings or none`);
  if (!/^[\d-]+@g\.us$/.test(jid)) throw new Error("WA_GROEP_JID is not a group jid");
  if (!/^\d{8,15}$/.test(persoon)) throw new Error("WA_GROEP_PERSOON is not a phone number (digits, international)");
  if (token.length < 32) throw new Error("WA_GROEP_TOKEN is shorter than 32 characters");
  if (token === env.WA_MCP_TOKEN) throw new Error("WA_GROEP_TOKEN must differ from WA_MCP_TOKEN");
  if (webhookGeheim.length < 32) throw new Error("WA_GROEP_WEBHOOK_SECRET is shorter than 32 characters");
  // The address holds a token, so it is not repeated here.
  if (!URL.canParse(webhookUrl) || new URL(webhookUrl).protocol !== "https:") throw new Error("WA_GROEP_WEBHOOK_URL is not an https address");
  return { jid, persoon: `${persoon}@s.whatsapp.net`, token, webhookUrl, webhookGeheim };
}

export function loadConfig(): Config {
  const token = process.env.WA_MCP_TOKEN ?? "";
  if (token.length < 32) {
    throw new Error("WA_MCP_TOKEN is missing or shorter than 32 characters");
  }
  const ownNumber = (process.env.WA_OWN_NUMBER ?? "").replace(/\D/g, "");
  const transcribeUrl = (process.env.WA_TRANSCRIBE_URL ?? "").trim().replace(/\/+$/, "");
  if (transcribeUrl) {
    let proto = "";
    try {
      proto = new URL(transcribeUrl).protocol;
    } catch {
      /* reported below */
    }
    if (proto !== "http:" && proto !== "https:") throw new Error("WA_TRANSCRIBE_URL must be an http(s) URL");
  }
  return {
    dataDir: path.resolve(process.env.DATA_DIR ?? "./data"),
    port: int("PORT", 47830, 1, 65535),
    bindHost: process.env.BIND_HOST ?? "0.0.0.0",
    allowedHosts: (process.env.WA_MCP_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    token,
    ownNumber,
    retentionDays: int("WA_RETENTION_DAYS", 90, 1, 3650),
    sendMaxPerHour: int("WA_SEND_MAX_PER_HOUR", 20, 1, 500),
    approvalTtlMinutes: int("WA_APPROVAL_TTL_MINUTES", 30, 1, 240),
    directSend: directSendMode(process.env.WA_DIRECT_SEND),
    freePeople: freePeople(process.env.WA_FREE_PEOPLE),
    freeGroups: freeGroups(process.env.WA_FREE_GROUPS),
    logLevel: process.env.LOG_LEVEL ?? "info",
    baileysLogLevel: process.env.BAILEYS_LOG_LEVEL ?? "error",
    presenceUnavailable: bool("WA_PRESENCE_UNAVAILABLE", true),
    silenceAlarmMinutes: int("WA_SILENCE_ALARM_MINUTES", 360, 0, 100000),
    mediaEnabled: bool("WA_MEDIA_ENABLED", true),
    mediaImageMaxBytes: int("WA_MEDIA_IMAGE_MAX_MB", 5, 1, 50) * 1024 * 1024,
    mediaVoiceMaxBytes: int("WA_MEDIA_VOICE_MAX_MB", 10, 1, 50) * 1024 * 1024,
    mediaVideoMaxBytes: int("WA_MEDIA_VIDEO_MAX_MB", 32, 1, 100) * 1024 * 1024,
    mediaDocumentMaxBytes: int("WA_MEDIA_DOCUMENT_MAX_MB", 16, 1, 100) * 1024 * 1024,
    mediaDocumentReturnMaxBytes: int("WA_MEDIA_DOCUMENT_RETURN_MAX_MB", 10, 1, 50) * 1024 * 1024,
    mediaRetentionDays: int("WA_MEDIA_RETENTION_DAYS", 7, 1, 365),
    transcribeUrl,
    transcribeModel: process.env.WA_TRANSCRIBE_MODEL?.trim() || "whisper-large-v3-turbo",
    transcribeToken: process.env.WA_TRANSCRIBE_TOKEN?.trim() ?? "",
    transcribeLanguage: (process.env.WA_TRANSCRIBE_LANGUAGE ?? "nl").trim(),
    transcribeTimeoutSeconds: int("WA_TRANSCRIBE_TIMEOUT_SECONDS", 600, 5, 1800),
    transcribeMaxSeconds: int("WA_TRANSCRIBE_MAX_SECONDS", 600, 10, 7200),
    uploadsUrl: (process.env.WA_UPLOADS_URL ?? "").trim().replace(/\/+$/, ""),
    uploadsToken: (process.env.WA_UPLOADS_TOKEN ?? "").trim(),
    vaultHours: int("WA_VAULT_HOURS", 4, 1, 24),
    ...akkoordConfig(process.env),
    groep: groepConfig(process.env),
  };
}
