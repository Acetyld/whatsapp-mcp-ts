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
  logLevel: string;
  baileysLogLevel: string;
  /** Mark the account unavailable after connecting, so the phone keeps its notifications. */
  presenceUnavailable: boolean;
  /** Alarm when nothing arrived for this many minutes while connected (0 = off). */
  silenceAlarmMinutes: number;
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

export function loadConfig(): Config {
  const token = process.env.WA_MCP_TOKEN ?? "";
  if (token.length < 32) {
    throw new Error("WA_MCP_TOKEN is missing or shorter than 32 characters");
  }
  const ownNumber = (process.env.WA_OWN_NUMBER ?? "").replace(/\D/g, "");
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
    logLevel: process.env.LOG_LEVEL ?? "info",
    baileysLogLevel: process.env.BAILEYS_LOG_LEVEL ?? "error",
    presenceUnavailable: bool("WA_PRESENCE_UNAVAILABLE", true),
    silenceAlarmMinutes: int("WA_SILENCE_ALARM_MINUTES", 360, 0, 100000),
  };
}
