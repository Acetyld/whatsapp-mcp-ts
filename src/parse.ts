import {
  getContentType,
  isJidGroup,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  type WAMessage,
} from "baileys";

export type MessageKind =
  | "text"
  | "image"
  | "video"
  | "gif"
  | "audio"
  | "voice"
  | "document"
  | "sticker"
  | "location"
  | "contact"
  | "poll"
  | "event"
  | "other";

export type ParsedMessage = {
  type: "message";
  id: string;
  fromMe: boolean;
  /** remoteJid as sent, normalised (may be a LID). */
  chatJid: string;
  /** The other form of the chat jid (phone number or LID), when WhatsApp sent it. */
  chatAlt: string | null;
  /** Who wrote it: participant in groups, the chat in 1:1, null for own messages. */
  senderJid: string | null;
  senderAlt: string | null;
  pushName: string | null;
  ts: number;
  kind: MessageKind;
  text: string | null;
  mediaType: string | null;
  fileName: string | null;
  quotedId: string | null;
};

export type ParsedEdit = { type: "edit"; targetId: string; text: string | null; ts: number };
export type ParsedRevoke = { type: "revoke"; targetId: string; ts: number };
export type ParsedReaction = {
  type: "reaction";
  targetId: string;
  /** Empty string: the reaction was removed. */
  emoji: string;
  reactorJid: string;
  ts: number;
};
export type ParsedIgnore = { type: "ignore"; reason: string };

export type Parsed = ParsedMessage | ParsedEdit | ParsedRevoke | ParsedReaction | ParsedIgnore;

/** messageTimestamp is a number, a Long or a string depending on the path it came through. */
export function toSeconds(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") return Math.floor(value);
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return Math.floor(Number(value)) || 0;
  if (typeof value === "object" && value !== null && "toNumber" in value) {
    return (value as { toNumber(): number }).toNumber();
  }
  return Math.floor(Number(String(value))) || 0;
}

function norm(jid: string | null | undefined): string | null {
  if (!jid) return null;
  const n = jidNormalizedUser(jid);
  return n || null;
}

type AnyContent = { [k: string]: unknown } & {
  contextInfo?: proto.IContextInfo | null;
};

/** Text, kind and media details of one (already unwrapped) message body. */
export function describeContent(content: proto.IMessage | null | undefined): {
  kind: MessageKind;
  text: string | null;
  mediaType: string | null;
  fileName: string | null;
  quotedId: string | null;
} | null {
  const type = getContentType(content ?? undefined);
  if (!content || !type) return null;
  const body = content[type] as unknown;
  const ctx = (typeof body === "object" && body !== null ? (body as AnyContent).contextInfo : null) ?? null;
  const quotedId = ctx?.stanzaId || null;
  const base = { mediaType: null as string | null, fileName: null as string | null, quotedId };

  switch (type) {
    case "conversation":
      return { ...base, kind: "text", text: (content.conversation ?? "") || null };
    case "extendedTextMessage":
      return { ...base, kind: "text", text: content.extendedTextMessage?.text || null };
    case "imageMessage":
      return {
        ...base,
        kind: "image",
        text: content.imageMessage?.caption || null,
        mediaType: content.imageMessage?.mimetype || "image",
      };
    case "videoMessage":
    case "ptvMessage": {
      const v = content.videoMessage ?? content.ptvMessage;
      return {
        ...base,
        kind: v?.gifPlayback ? "gif" : "video",
        text: v?.caption || null,
        mediaType: v?.mimetype || "video",
      };
    }
    case "audioMessage":
      return {
        ...base,
        kind: content.audioMessage?.ptt ? "voice" : "audio",
        text: null,
        mediaType: content.audioMessage?.mimetype || "audio",
      };
    case "documentMessage":
      return {
        ...base,
        kind: "document",
        text: content.documentMessage?.caption || null,
        mediaType: content.documentMessage?.mimetype || "document",
        fileName: content.documentMessage?.fileName || content.documentMessage?.title || null,
      };
    case "stickerMessage":
      return { ...base, kind: "sticker", text: null, mediaType: content.stickerMessage?.mimetype || "sticker" };
    case "locationMessage":
    case "liveLocationMessage": {
      const l = content.locationMessage ?? content.liveLocationMessage;
      const loc = content.locationMessage;
      const parts = [loc?.name, loc?.address].filter(Boolean);
      const coords =
        l?.degreesLatitude != null && l?.degreesLongitude != null
          ? `${l.degreesLatitude},${l.degreesLongitude}`
          : null;
      return {
        ...base,
        kind: "location",
        text: [parts.join(", "), coords].filter(Boolean).join(" ") || null,
      };
    }
    case "contactMessage":
      return { ...base, kind: "contact", text: content.contactMessage?.displayName || null };
    case "contactsArrayMessage": {
      const names = (content.contactsArrayMessage?.contacts ?? []).map((c) => c.displayName).filter(Boolean);
      return { ...base, kind: "contact", text: names.join(", ") || content.contactsArrayMessage?.displayName || null };
    }
    case "pollCreationMessage":
    case "pollCreationMessageV2":
    case "pollCreationMessageV3":
    case "pollCreationMessageV5": {
      const p = (content[type] ?? null) as proto.Message.IPollCreationMessage | null;
      const options = (p?.options ?? []).map((o) => o.optionName).filter(Boolean);
      return {
        ...base,
        kind: "poll",
        text: [p?.name, options.length ? `(${options.join(" / ")})` : ""].filter(Boolean).join(" ") || null,
      };
    }
    case "eventMessage":
      return { ...base, kind: "event", text: content.eventMessage?.name || null };
    case "buttonsResponseMessage":
      return { ...base, kind: "text", text: content.buttonsResponseMessage?.selectedDisplayText || null };
    case "listResponseMessage":
      return { ...base, kind: "text", text: content.listResponseMessage?.title || null };
    case "templateButtonReplyMessage":
      return { ...base, kind: "text", text: content.templateButtonReplyMessage?.selectedDisplayText || null };
    default:
      return { ...base, kind: "other", text: null, mediaType: type };
  }
}

const MISSED_CALL = new Set<number>([
  proto.WebMessageInfo.StubType.CALL_MISSED_VOICE,
  proto.WebMessageInfo.StubType.CALL_MISSED_VIDEO,
  proto.WebMessageInfo.StubType.CALL_MISSED_GROUP_VOICE,
  proto.WebMessageInfo.StubType.CALL_MISSED_GROUP_VIDEO,
]);

/** From someone else, visible on the phone, but nothing we can store: a missed call or a message we could not decrypt. */
export function isUnreadable(msg: WAMessage): boolean {
  if (msg.key?.fromMe) return false;
  const content = normalizeMessageContent(msg.message);
  if (content) return getContentType(content) === "placeholderMessage";
  const stub = msg.messageStubType;
  return stub === proto.WebMessageInfo.StubType.CIPHERTEXT || (typeof stub === "number" && MISSED_CALL.has(stub));
}

/** Message types that carry nothing a person wrote (key distribution, poll votes, receipts, ...). */
const SILENT_TYPES = new Set([
  "senderKeyDistributionMessage",
  "pollUpdateMessage",
  "encReactionMessage",
  "keepInChatMessage",
  "pinInChatMessage",
  "messageHistoryBundle",
  "messageHistoryNotice",
  "botInvokeMessage",
  "callLogMesssage",
  "encEventResponseMessage",
  "secretEncryptedMessage",
  "requestPhoneNumberMessage",
  "placeholderMessage",
  "deviceSentMessage",
]);

export function parseMessage(msg: WAMessage): Parsed {
  const key = msg.key;
  if (!key?.id || !key.remoteJid) return { type: "ignore", reason: "no key" };
  const remote = key.remoteJid;
  if (remote === "status@broadcast") return { type: "ignore", reason: "status" };
  if (remote.endsWith("@newsletter")) return { type: "ignore", reason: "newsletter" };
  if (remote.endsWith("@broadcast")) return { type: "ignore", reason: "broadcast" };

  const ts = toSeconds(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
  const content = normalizeMessageContent(msg.message);
  if (!content) return { type: "ignore", reason: msg.messageStubType ? "stub" : "empty" };

  const isGroup = Boolean(isJidGroup(remote));
  const fromMe = Boolean(key.fromMe);

  // Delete for everyone, and edits.
  const pm = content.protocolMessage;
  if (pm) {
    const targetId = pm.key?.id;
    if (pm.type === proto.Message.ProtocolMessage.Type.REVOKE && targetId) {
      return { type: "revoke", targetId, ts };
    }
    if (pm.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && targetId) {
      const edited = describeContent(normalizeMessageContent(pm.editedMessage));
      const ms = toSeconds(pm.timestampMs);
      return { type: "edit", targetId, text: edited?.text ?? null, ts: ms ? Math.floor(ms / 1000) : ts };
    }
    return { type: "ignore", reason: "protocol" };
  }

  if (content.reactionMessage) {
    const r = content.reactionMessage;
    if (!r.key?.id) return { type: "ignore", reason: "reaction without target" };
    const reactor = fromMe ? "me" : norm(isGroup ? key.participant : remote) ?? "unknown";
    return {
      type: "reaction",
      targetId: r.key.id,
      emoji: r.text ?? "",
      reactorJid: reactor,
      ts: toSeconds(r.senderTimestampMs) ? Math.floor(toSeconds(r.senderTimestampMs) / 1000) : ts,
    };
  }

  const type = getContentType(content);
  if (!type) return { type: "ignore", reason: "no content" };
  if (SILENT_TYPES.has(type)) return { type: "ignore", reason: type };

  const described = describeContent(content);
  if (!described) return { type: "ignore", reason: "no content" };

  const senderJid = fromMe ? null : norm(isGroup ? key.participant : remote);
  const senderAlt = fromMe ? null : norm(isGroup ? key.participantAlt : key.remoteJidAlt);

  return {
    type: "message",
    id: key.id,
    fromMe,
    chatJid: norm(remote)!,
    chatAlt: isGroup ? null : norm(key.remoteJidAlt),
    senderJid,
    senderAlt,
    pushName: fromMe ? null : msg.pushName || null,
    ts,
    ...described,
  };
}
