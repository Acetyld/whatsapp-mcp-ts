import { proto, type WAMessage } from "baileys";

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
