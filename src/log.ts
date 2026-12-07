import pino from "pino";

/**
 * Logs go to stdout as JSON and Docker rotates them. They carry ids, counts and lengths only:
 * never message text, phone numbers, names, pairing codes or tokens. The redact list is a second
 * line of defence for fields Baileys itself might log.
 */
const redact = {
  paths: [
    "msg.message",
    "message",
    "*.message",
    "text",
    "*.text",
    "qr",
    "*.qr",
    "code",
    "pairingCode",
    "creds",
    "*.creds",
    "key.remoteJid",
    "key.participant",
    "*.key.remoteJid",
    "*.key.participant",
    "jid",
    "*.jid",
    "pushName",
    "*.pushName",
    "authorization",
    "req.headers.authorization",
  ],
  censor: "[redacted]",
};

export function makeLogger(level: string) {
  return pino({ level, redact, base: undefined, timestamp: pino.stdTimeFunctions.isoTime });
}

export type Logger = ReturnType<typeof makeLogger>;
