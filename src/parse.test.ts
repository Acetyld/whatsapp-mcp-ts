import assert from "node:assert/strict";
import { test } from "node:test";
import Long from "long";
import { proto } from "baileys";
import { parseMessage, toSeconds } from "./parse.ts";
import { GROUP, LID, msg, PN } from "./test-helpers.ts";

test("plain and extended text", () => {
  const a = parseMessage(msg({ chat: PN, message: { conversation: "hoi" } }));
  assert.equal(a.type, "message");
  assert.equal(a.type === "message" && a.text, "hoi");
  const b = parseMessage(msg({ chat: PN, message: { extendedTextMessage: { text: "met link https://x.nl" } } }));
  assert.equal(b.type === "message" && b.kind, "text");
  assert.equal(b.type === "message" && b.text, "met link https://x.nl");
});

test("ephemeral, view-once and document-with-caption wrappers are unwrapped", () => {
  const eph = parseMessage(
    msg({ chat: PN, message: { ephemeralMessage: { message: { extendedTextMessage: { text: "verdwijnt" } } } } }),
  );
  assert.equal(eph.type === "message" && eph.text, "verdwijnt");
  const vo = parseMessage(
    msg({ chat: PN, message: { viewOnceMessageV2: { message: { imageMessage: { caption: "kijk", mimetype: "image/jpeg" } } } } }),
  );
  assert.equal(vo.type === "message" && vo.kind, "image");
  assert.equal(vo.type === "message" && vo.text, "kijk");
  const doc = parseMessage(
    msg({
      chat: PN,
      message: {
        documentWithCaptionMessage: {
          message: { documentMessage: { fileName: "factuur.pdf", caption: "zie bijlage", mimetype: "application/pdf" } },
        },
      },
    }),
  );
  assert.equal(doc.type === "message" && doc.kind, "document");
  assert.equal(doc.type === "message" && doc.fileName, "factuur.pdf");
  assert.equal(doc.type === "message" && doc.text, "zie bijlage");
});

test("media without caption is kept, with its kind", () => {
  const img = parseMessage(msg({ chat: PN, message: { imageMessage: { mimetype: "image/jpeg" } } }));
  assert.equal(img.type, "message");
  assert.equal(img.type === "message" && img.kind, "image");
  assert.equal(img.type === "message" && img.text, null);
  const voice = parseMessage(msg({ chat: PN, message: { audioMessage: { ptt: true, mimetype: "audio/ogg" } } }));
  assert.equal(voice.type === "message" && voice.kind, "voice");
  const sticker = parseMessage(msg({ chat: PN, message: { stickerMessage: {} } }));
  assert.equal(sticker.type === "message" && sticker.kind, "sticker");
});

test("quote id comes from contextInfo", () => {
  const p = parseMessage(
    msg({ chat: PN, message: { extendedTextMessage: { text: "ja", contextInfo: { stanzaId: "ORIG1", participant: PN } } } }),
  );
  assert.equal(p.type === "message" && p.quotedId, "ORIG1");
  const img = parseMessage(
    msg({ chat: PN, message: { imageMessage: { caption: "deze", contextInfo: { stanzaId: "ORIG2" } } } }),
  );
  assert.equal(img.type === "message" && img.quotedId, "ORIG2");
});

test("revoke and edit protocol messages", () => {
  const rev = parseMessage(
    msg({ chat: PN, message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: "T1" } } } }),
  );
  assert.deepEqual(rev, { type: "revoke", targetId: "T1", ts: 1_765_000_000 });
  const edit = parseMessage(
    msg({
      chat: PN,
      message: {
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
          key: { id: "T2" },
          editedMessage: { conversation: "nieuwe tekst" },
          timestampMs: 1_765_000_100_000,
        },
      },
    }),
  );
  assert.deepEqual(edit, { type: "edit", targetId: "T2", text: "nieuwe tekst", ts: 1_765_000_100 });
  const other = parseMessage(
    msg({ chat: PN, message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING } } }),
  );
  assert.equal(other.type, "ignore");
});

test("edited message wrapper (editedMessage) is read as an edit", () => {
  const p = parseMessage(
    msg({
      chat: PN,
      message: {
        editedMessage: {
          message: {
            protocolMessage: {
              type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
              key: { id: "T3" },
              editedMessage: { extendedTextMessage: { text: "gecorrigeerd" } },
            },
          },
        },
      },
    }),
  );
  assert.equal(p.type, "edit");
  assert.equal(p.type === "edit" && p.text, "gecorrigeerd");
});

test("reactions: group participant, removal, own", () => {
  const r = parseMessage(
    msg({ chat: GROUP, participant: LID, message: { reactionMessage: { key: { id: "M1" }, text: "👍" } } }),
  );
  assert.equal(r.type, "reaction");
  assert.equal(r.type === "reaction" && r.reactorJid, LID);
  const removed = parseMessage(msg({ chat: PN, message: { reactionMessage: { key: { id: "M1" }, text: "" } } }));
  assert.equal(removed.type === "reaction" && removed.emoji, "");
  const own = parseMessage(msg({ chat: PN, fromMe: true, message: { reactionMessage: { key: { id: "M1" }, text: "❤️" } } }));
  assert.equal(own.type === "reaction" && own.reactorJid, "me");
});

test("status, newsletters, broadcasts, stubs and key distribution are ignored", () => {
  assert.equal(parseMessage(msg({ chat: "status@broadcast", message: { conversation: "x" } })).type, "ignore");
  assert.equal(parseMessage(msg({ chat: "1203630@newsletter", message: { conversation: "x" } })).type, "ignore");
  assert.equal(parseMessage(msg({ chat: PN, message: null })).type, "ignore");
  assert.equal(
    parseMessage(msg({ chat: GROUP, participant: PN, message: { senderKeyDistributionMessage: { groupId: GROUP } } })).type,
    "ignore",
  );
  assert.equal(parseMessage(msg({ chat: PN, message: { pollUpdateMessage: {} } })).type, "ignore");
});

test("sender and alt ids in groups and 1:1", () => {
  const g = parseMessage(
    msg({ chat: GROUP, participant: LID, participantAlt: PN, message: { conversation: "x" }, pushName: "Jan" }),
  );
  assert.equal(g.type === "message" && g.senderJid, LID);
  assert.equal(g.type === "message" && g.senderAlt, PN);
  assert.equal(g.type === "message" && g.chatAlt, null);
  assert.equal(g.type === "message" && g.pushName, "Jan");
  const d = parseMessage(msg({ chat: LID, chatAlt: PN, message: { conversation: "x" } }));
  assert.equal(d.type === "message" && d.chatAlt, PN);
  assert.equal(d.type === "message" && d.senderJid, LID);
  const mine = parseMessage(msg({ chat: PN, fromMe: true, message: { conversation: "x" } }));
  assert.equal(mine.type === "message" && mine.senderJid, null);
});

test("device suffix in jids is normalised", () => {
  const p = parseMessage(msg({ chat: GROUP, participant: "31612345678:12@s.whatsapp.net", message: { conversation: "x" } }));
  assert.equal(p.type === "message" && p.senderJid, PN);
});

test("polls, locations, contacts", () => {
  const poll = parseMessage(
    msg({ chat: GROUP, participant: PN, message: { pollCreationMessageV3: { name: "Eten?", options: [{ optionName: "pizza" }, { optionName: "sushi" }] } } }),
  );
  assert.equal(poll.type === "message" && poll.kind, "poll");
  assert.equal(poll.type === "message" && poll.text, "Eten? (pizza / sushi)");
  const loc = parseMessage(msg({ chat: PN, message: { locationMessage: { degreesLatitude: 52.5, degreesLongitude: 6.6, name: "Thuis" } } }));
  assert.equal(loc.type === "message" && loc.text, "Thuis 52.5,6.6");
  const vc = parseMessage(msg({ chat: PN, message: { contactMessage: { displayName: "Piet" } } }));
  assert.equal(vc.type === "message" && vc.text, "Piet");
});

test("timestamps: number, Long, string, missing", () => {
  assert.equal(toSeconds(5), 5);
  assert.equal(toSeconds(Long.fromNumber(1_765_000_000)), 1_765_000_000);
  assert.equal(toSeconds("1765000000"), 1_765_000_000);
  assert.equal(toSeconds(null), 0);
  const p = parseMessage({ ...msg({ chat: PN, message: { conversation: "x" } }), messageTimestamp: Long.fromNumber(1_700_000_000) });
  assert.equal(p.type === "message" && p.ts, 1_700_000_000);
});
