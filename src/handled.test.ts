import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chatModificationToAppPatch, proto, WAMessageStubType, type ChatModification, type WAMessage, type WASocket } from "baileys";
import { Approvals } from "./approvals.ts";
import { openMemoryDb } from "./db.ts";
import { makeLogger } from "./log.ts";
import { MediaStore } from "./media.ts";
import { Queries } from "./queries.ts";
import { State } from "./state.ts";
import { Store } from "./store.ts";
import { GROUP, LID, msg, PN, testConfig } from "./test-helpers.ts";
import { buildServer } from "./tools.ts";
import { Uploads } from "./uploads.ts";
import { WhatsApp } from "./wa.ts";

type Call = { mod: ChatModification; jid: string };

/** chat_afhandelen through the real tools, WhatsApp class and store. Only Baileys' socket is a stand-in. */
async function setup(opts: { unarchiveChats?: boolean; onModify?: (call: Call, n: number) => void } = {}) {
  const cfg = testConfig();
  const log = makeLogger("silent");
  const store = new Store(openMemoryDb());
  const wa = new WhatsApp(cfg, log, State.open(cfg.dataDir));
  wa.attach(store, null);
  const calls: Call[] = [];
  const held: WAMessage[] = [];
  const parts: Record<string, unknown> = {
    ev: {
      // Baileys holds messages back while a change is under way; flush hands them over.
      flush() {
        if (held.length) wa.onMessages(held.splice(0), "notify");
        return true;
      },
    },
    authState: { creds: { accountSettings: { unarchiveChats: opts.unarchiveChats ?? false } } },
    async chatModify(mod: ChatModification, jid: string) {
      calls.push({ mod, jid });
      opts.onModify?.({ mod, jid }, calls.length);
    },
  };
  // Anything else on the socket (a receipt, presence, a message) fails the test.
  wa.sock = new Proxy(parts, {
    get(target, name) {
      if (!(name in target)) throw new Error(`unexpected use of the socket: ${String(name)}`);
      return target[name as string];
    },
  }) as unknown as WASocket;
  wa.state = "verbonden";
  wa.caughtUp = true;
  const queries = new Queries(store);
  const server = buildServer({
    cfg,
    wa,
    queries,
    approvals: new Approvals(store, { ttlMinutes: 30, maxPerHour: 20 }),
    media: new MediaStore(cfg, store, log),
    uploads: new Uploads({ url: "", token: "", dataDir: cfg.dataDir }),
    log,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Record<string, unknown>, name = "chat_afhandelen") => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content[0]!.text;
    return { isError: Boolean(r.isError), text, json: text.startsWith("{") ? JSON.parse(text) : null };
  };
  const arrive = (...m: WAMessage[]) => wa.onMessages(m, "notify");
  return { store, wa, calls, held, call, arrive };
}

const T = 1_766_500_000;
const hi = (id: string, ts = T, over: Partial<Parameters<typeof msg>[0]> = {}) => msg({ id, chat: PN, ts, message: { conversation: "hoi" }, ...over });

test("a handled chat is marked read and archived, up to the message that was read", async () => {
  const { store, calls, call, arrive } = await setup();
  arrive(hi("A1"), hi("A2", T + 5));
  const r = await call({ chat: PN, laatste_bericht_id: "A2" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    { gelukt: r.json.gelukt, gelezen: r.json.op_gelezen_gezet, archief: r.json.gearchiveerd, terug: r.json.nieuw_bericht_haalt_uit_archief },
    { gelukt: true, gelezen: true, archief: true, terug: false },
  );
  const range = { lastMessageTimestamp: T + 5, messages: [{ key: { remoteJid: PN, id: "A2", fromMe: false }, timestamp: T + 5 }] };
  assert.deepEqual(calls, [
    { mod: { markRead: true, lastMessages: range }, jid: PN },
    { mod: { archive: true, lastMessages: range }, jid: PN },
  ]);
  assert.equal(store.isArchived(PN), true);
});

test("a newer message in the chat: nothing changes and the tool says so", async () => {
  const { store, calls, call, arrive } = await setup();
  arrive(hi("B1"), hi("B2", T + 60));
  const r = await call({ chat: PN, laatste_bericht_id: "B1" });
  assert.equal(r.isError, true);
  assert.match(r.text, /nieuwer bericht.*niets gewijzigd/);
  assert.equal(calls.length, 0);
  assert.equal(store.isArchived(PN), false);
});

test("a message Baileys still holds back counts as newer", async () => {
  const { calls, held, call, arrive } = await setup();
  arrive(hi("C1"));
  held.push(hi("C2", T + 1));
  const r = await call({ chat: PN, laatste_bericht_id: "C1" });
  assert.match(r.text, /nieuwer bericht/);
  assert.equal(calls.length, 0);
});

test("a message that arrives between the two changes stops the archiving", async () => {
  const s = await setup({ onModify: (_c, n) => n === 1 && s.held.push(hi("D2", T + 9)) });
  s.arrive(hi("D1"));
  const r = await s.call({ chat: PN, laatste_bericht_id: "D1" });
  assert.equal(r.isError, true);
  assert.equal(r.json.gelukt, false);
  assert.equal(r.json.op_gelezen_gezet, true);
  assert.equal(r.json.gearchiveerd, false);
  assert.match(r.json.melding, /nieuwer bericht.*half uitgevoerd/);
  assert.equal(s.calls.length, 1);
  assert.equal(s.store.isArchived(PN), false);
});

test("a missed call or an unreadable message after the last one: nothing changes", async () => {
  for (const stub of [WAMessageStubType.CALL_MISSED_VOICE, WAMessageStubType.CIPHERTEXT]) {
    const { calls, call, arrive } = await setup();
    const unread = msg({ id: "E2", chat: PN, ts: T + 30, message: null });
    unread.messageStubType = stub;
    arrive(hi("E1"), unread);
    const r = await call({ chat: PN, laatste_bericht_id: "E1" });
    assert.match(r.text, /niet kan tonen.*niets gewijzigd/);
    assert.equal(calls.length, 0);
    // The sender's phone sent it again and now it can be read: that message is the last one.
    arrive(hi("E2", T + 30));
    assert.equal((await call({ chat: PN, laatste_bericht_id: "E2" })).isError, false);
  }
});

test("an unknown chat, an unknown message and a message from another chat change nothing", async () => {
  const { calls, call, arrive } = await setup();
  arrive(hi("F1"), msg({ id: "F2", chat: GROUP, participant: LID, ts: T, message: { conversation: "groep" } }));
  assert.match((await call({ chat: "Niemand", laatste_bericht_id: "F1" })).text, /geen chat of contact gevonden/);
  assert.match((await call({ chat: "31699999999", laatste_bericht_id: "F1" })).text, /andere chat/);
  assert.match((await call({ chat: PN, laatste_bericht_id: "NOPE" })).text, /niet gevonden/);
  assert.match((await call({ chat: PN, laatste_bericht_id: "F2" })).text, /andere chat/);
  assert.match((await call({ chat: "", laatste_bericht_id: "F1" })).text, /chat/);
  assert.equal(calls.length, 0);
});

test("undo takes the chat out of the archive and marks it unread, also with a newer message", async () => {
  const { store, calls, call, arrive } = await setup();
  arrive(hi("G1"));
  await call({ chat: PN, laatste_bericht_id: "G1" });
  arrive(hi("G2", T + 20));
  assert.equal(store.isArchived(PN), true);
  calls.length = 0;
  const r = await call({ chat: PN, laatste_bericht_id: "G1", terugdraaien: true });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.uit_archief_gehaald, true);
  assert.equal(r.json.op_ongelezen_gezet, true);
  assert.equal(store.isArchived(PN), false);
  assert.deepEqual(calls.map((c) => ("archive" in c.mod ? ["archive", c.mod.archive] : ["markRead", (c.mod as { markRead: boolean }).markRead])), [
    ["archive", false],
    ["markRead", false],
  ]);
  assert.equal((calls[0]!.mod as { lastMessages: { lastMessageTimestamp: number } }).lastMessages.lastMessageTimestamp, T + 20);
});

test("WhatsApp refuses or does not answer: the answer names what did and did not happen", async () => {
  const first = await setup({
    onModify: () => {
      throw new Error("Timed Out");
    },
  });
  first.arrive(hi("H1"));
  const none = await first.call({ chat: PN, laatste_bericht_id: "H1" });
  assert.equal(none.isError, true);
  assert.deepEqual([none.json.op_gelezen_gezet, none.json.gearchiveerd], [false, false]);
  assert.match(none.json.melding, /Timed Out.*Niet bevestigd/);

  const second = await setup({
    onModify: (_c, n) => {
      if (n === 2) throw new Error("conflict");
    },
  });
  second.arrive(hi("H1"));
  const half = await second.call({ chat: PN, laatste_bericht_id: "H1" });
  assert.equal(half.isError, true);
  assert.deepEqual([half.json.op_gelezen_gezet, half.json.gearchiveerd], [true, false]);
  assert.equal(second.store.isArchived(PN), false);
});

test("not connected, or still catching up after a reconnect: nothing changes", async () => {
  const { wa, calls, call, arrive } = await setup();
  arrive(hi("I1"));
  wa.caughtUp = false;
  assert.match((await call({ chat: PN, laatste_bericht_id: "I1" })).text, /haalt nog berichten op/);
  wa.caughtUp = true;
  wa.state = "opnieuw_verbinden";
  assert.match((await call({ chat: PN, laatste_bericht_id: "I1" })).text, /niet verbonden/);
  assert.equal(calls.length, 0);
});

test("a connection counts as caught up only after WhatsApp handed over what was waiting", async () => {
  const { wa } = await setup();
  wa.sock = null;
  const update = (u: object) => (wa as unknown as { onConnection(u: object): void }).onConnection(u);
  update({ connection: "connecting", receivedPendingNotifications: false });
  assert.equal(wa.caughtUp, false);
  update({ connection: "open" });
  assert.equal(wa.caughtUp, false);
  update({ receivedPendingNotifications: true });
  assert.equal(wa.caughtUp, true);
  update({ connection: "close" });
  assert.equal(wa.caughtUp, false);
});

test("a chat the phone keeps under a LID is changed under that LID", async () => {
  const { store, calls, call, arrive } = await setup();
  arrive(hi("J1", T, { chat: LID, chatAlt: PN }));
  assert.equal((await call({ chat: PN, laatste_bericht_id: "J1" })).isError, false);
  assert.deepEqual(calls.map((c) => c.jid), [LID, LID]);
  assert.equal(store.isArchived(PN), true, "stored under the phone number, as always");
  // Addressed by number, while a LID is known.
  arrive(hi("J2", T + 1));
  await call({ chat: PN, laatste_bericht_id: "J2" });
  assert.equal(calls[2]!.jid, LID);
  assert.equal((calls[2]!.mod as { lastMessages: { messages: { key: { remoteJid: string } }[] } }).lastMessages.messages[0]!.key.remoteJid, LID);
});

test("in a group the key names who sent the message; without a known key only the time goes along", async () => {
  const { store, calls, call, arrive } = await setup();
  arrive(msg({ id: "K1", chat: GROUP, participant: LID, ts: T, message: { conversation: "groep" } }));
  await call({ chat: GROUP, laatste_bericht_id: "K1" });
  const range = (i: number) => (calls[i]!.mod as { lastMessages: { messages?: { key: object }[] } }).lastMessages;
  assert.deepEqual(range(0).messages![0]!.key, { remoteJid: GROUP, id: "K1", fromMe: false, participant: LID });
  // Deleted for everyone: the stored message is gone, the row remains.
  store.applyRevoke("K1", T + 1);
  await call({ chat: GROUP, laatste_bericht_id: "K1" });
  assert.deepEqual(range(2), { lastMessageTimestamp: T });
});

test("what goes to WhatsApp is a change for the own devices, with the range in it", async () => {
  const { calls, call, arrive } = await setup();
  arrive(hi("L1"));
  await call({ chat: PN, laatste_bericht_id: "L1" });
  const [read, archive] = calls.map((c) => {
    const patch = chatModificationToAppPatch(c.mod, c.jid);
    assert.equal(patch.type, "regular_low");
    // Through the wire format and back, as Baileys encodes it.
    const data = proto.SyncActionData.decode(proto.SyncActionData.encode(proto.SyncActionData.fromObject({ value: patch.syncAction })).finish());
    return { index: patch.index, value: data.value! };
  });
  assert.deepEqual(read!.index, ["markChatAsRead", PN]);
  assert.equal(read!.value.markChatAsReadAction!.read, true);
  assert.deepEqual(archive!.index, ["archive", PN]);
  assert.equal(archive!.value.archiveChatAction!.archived, true);
  for (const range of [read!.value.markChatAsReadAction!.messageRange!, archive!.value.archiveChatAction!.messageRange!]) {
    assert.equal(Number(range.lastMessageTimestamp), T);
    assert.equal(range.messages![0]!.key!.id, "L1");
    assert.equal(Number(range.messages![0]!.timestamp), T);
  }
});

test("a new message in an archived chat: found with gearchiveerd, and back in the list when WhatsApp unarchives it", async () => {
  const { wa, call, arrive } = await setup();
  arrive(hi("M1"));
  await call({ chat: PN, laatste_bericht_id: "M1" });
  arrive(hi("M2", T + 100));
  assert.equal((await call({}, "chats")).json.chats.length, 0);
  const all = (await call({ gearchiveerd: true }, "chats")).json.chats;
  assert.equal(all.length, 1);
  assert.equal(all[0].gearchiveerd, true);
  const read = (await call({ chat: PN }, "berichten")).json.berichten;
  assert.deepEqual(read.map((b: { id: string }) => b.id), ["M1", "M2"]);
  // "Keep chats archived" off: Baileys reports the chat as unarchived with the new message.
  wa.ingest("chats.update", [{ id: PN, archived: false }]);
  assert.equal((await call({}, "chats")).json.chats.length, 1);
});
