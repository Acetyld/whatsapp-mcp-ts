import pino from "pino";

/**
 * Logs go to stdout as JSON and Docker rotates them. They carry ids, counts and lengths only:
 * never message text, phone numbers, names, pairing codes or tokens. The redact list is a second
 * line of defence for fields Baileys itself might log: a stanza (node, xml) holds everything, its
 * attributes hold the numbers.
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
    ...["from", "to", "participant", "recipient", "sender", "senderAlt", "fromJid", "pn", "lid"].flatMap((k) => [k, `*.${k}`]),
    "node",
    "xml",
    "reasonNode",
    "fullErrorNode",
    "content",
    "pushName",
    "*.pushName",
    "authorization",
    "req.headers.authorization",
  ],
  censor: "[redacted]",
};

export function makeLogger(level: string, out?: pino.DestinationStream) {
  return pino({ level, redact, base: undefined, timestamp: pino.stdTimeFunctions.isoTime }, out as pino.DestinationStream);
}

export type Logger = ReturnType<typeof makeLogger>;
