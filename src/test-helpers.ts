import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { proto, type WAMessage } from "baileys";
import type { Config } from "./config.ts";

let seq = 0;

export function msg(opts: {
  id?: string;
  chat: string;
  chatAlt?: string;
  fromMe?: boolean;
  participant?: string;
  participantAlt?: string;
  ts?: number;
  message: proto.IMessage | null;
  pushName?: string;
}): WAMessage {
  return {
    key: {
      id: opts.id ?? `ID${++seq}`,
      remoteJid: opts.chat,
      remoteJidAlt: opts.chatAlt,
      fromMe: opts.fromMe ?? false,
      participant: opts.participant,
      participantAlt: opts.participantAlt,
    },
    messageTimestamp: opts.ts ?? 1_765_000_000,
    message: opts.message,
    pushName: opts.pushName,
  } as WAMessage;
}

export const PN = "31612345678@s.whatsapp.net";
export const LID = "123456789012345@lid";
export const GROUP = "120363012345678901@g.us";

/** A complete Config for tests, with its own temporary data directory. */
export function testConfig(over: Partial<Config> = {}): Config {
  return {
    dataDir: mkdtempSync(path.join(tmpdir(), "wa-mcp-test-")),
    port: 0,
    bindHost: "127.0.0.1",
    allowedHosts: [],
    token: "t".repeat(32),
    ownNumber: "31600000000",
    retentionDays: 90,
    sendMaxPerHour: 20,
    approvalTtlMinutes: 30,
    directSend: "alle",
    freePeople: [],
    freeGroups: [],
    logLevel: "silent",
    baileysLogLevel: "silent",
    presenceUnavailable: true,
    silenceAlarmMinutes: 0,
    mediaEnabled: true,
    mediaImageMaxBytes: 5 * 1024 * 1024,
    mediaVoiceMaxBytes: 10 * 1024 * 1024,
    mediaVideoMaxBytes: 32 * 1024 * 1024,
    mediaDocumentMaxBytes: 16 * 1024 * 1024,
    mediaDocumentReturnMaxBytes: 10 * 1024 * 1024,
    mediaRetentionDays: 7,
    transcribeUrl: "",
    transcribeModel: "whisper-large-v3-turbo",
    transcribeToken: "",
    transcribeLanguage: "nl",
    transcribeTimeoutSeconds: 30,
    transcribeMaxSeconds: 900,
    uploadsUrl: "",
    uploadsToken: "",
    vaultHours: 4,
    akkoord: null,
    akkoordAlleen: false,
    groep: null,
    ...over,
  };
}

export const IMAGE_MSG = (id: string, over: Partial<proto.Message.IImageMessage> = {}) =>
  msg({ id, chat: PN, message: { imageMessage: { mimetype: "image/jpeg", caption: "kijk", fileLength: 1234 as any, ...over } } });

export const DOC_MSG = (id: string, over: Partial<proto.Message.IDocumentMessage> = {}) =>
  msg({
    id,
    chat: PN,
    message: { documentMessage: { mimetype: "application/pdf", fileName: "Offerte december.pdf", fileLength: 2048 as any, ...over } },
  });

export const VOICE_MSG = (id: string, over: Partial<proto.Message.IAudioMessage> = {}, opts: { fromMe?: boolean } = {}) =>
  msg({
    id,
    chat: PN,
    fromMe: opts.fromMe,
    message: { audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true, seconds: 12, fileLength: 5000 as any, ...over } },
  });
