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
  wa.caughtUpAt = Date.now() - 60_000;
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

const steps = (calls: Call[]) => calls.map((c) => ("archive" in c.mod ? ["archive", c.mod.archive] : ["markRead", (c.mod as { markRead: boolean }).markRead]));

test("a message that arrives during one of the two changes: what was done is put back", async () => {
  for (const during of [1, 2]) {
    const s = await setup({ onModify: (_c, n) => n === during && s.held.push(hi("D2", T + 9)) });
    s.arrive(hi("D1"));
    const r = await s.call({ chat: PN, laatste_bericht_id: "D1" });
    assert.equal(r.isError, true);
    assert.deepEqual([r.json.gelukt, r.json.op_gelezen_gezet, r.json.gearchiveerd], [false, false, false]);
    assert.match(r.json.melding, /nieuwer bericht.*teruggezet/);
    assert.equal(s.store.isArchived(PN), false);
    assert.deepEqual(
      steps(s.calls),
      during === 1 ? [["markRead", true], ["markRead", false]] : [["markRead", true], ["archive", true], ["archive", false], ["markRead", false]],
    );
  }
});

test("putting it back fails: the answer says what is left", async () => {
  const s = await setup({
    onModify: (_c, n) => {
      if (n === 2) s.held.push(hi("D2", T + 9));
      if (n === 3) throw new Error("Timed Out");
    },
  });
  s.arrive(hi("D1"));
  const r = await s.call({ chat: PN, laatste_bericht_id: "D1" });
  assert.deepEqual([r.json.gelukt, r.json.op_gelezen_gezet, r.json.gearchiveerd], [false, true, true]);
  assert.match(r.json.melding, /nieuwer bericht.*terugzetten lukte niet/);
});

test("a missed call or an unreadable message keeps the chat where it is, also under a later message", async () => {
  for (const stub of [WAMessageStubType.CALL_MISSED_VOICE, WAMessageStubType.CIPHERTEXT]) {
    const { calls, call, arrive } = await setup();
    const unread = msg({ id: "E2", chat: PN, ts: T + 30, message: null });
    unread.messageStubType = stub;
    arrive(hi("E1"), unread);
    assert.match((await call({ chat: PN, laatste_bericht_id: "E1" })).text, /niet kan tonen.*niets gewijzigd/);
    arrive(hi("E3", T + 60));
    assert.match((await call({ chat: PN, laatste_bericht_id: "E3" })).text, /niet kan tonen/);
    assert.equal(calls.length, 0);
    // The owner answered: he has seen the chat.
    arrive(hi("E4", T + 90, { fromMe: true }));
    const r = await call({ chat: PN, laatste_bericht_id: "E4" });
    assert.equal(r.isError, false, r.text);
  }
});

test("an unreadable message that turns out to be a reaction no longer counts", async () => {
  const { call, arrive } = await setup();
  const failed = msg({ id: "Q2", chat: PN, ts: T + 30, message: null });
  failed.messageStubType = WAMessageStubType.CIPHERTEXT;
  arrive(hi("Q1"), failed);
  assert.match((await call({ chat: PN, laatste_bericht_id: "Q1" })).text, /niet kan tonen/);
  arrive(msg({ id: "Q2", chat: PN, ts: T + 30, message: { reactionMessage: { key: { id: "Q1", remoteJid: PN, fromMe: false }, text: "👍" } } }));
  assert.equal((await call({ chat: PN, laatste_bericht_id: "Q1" })).isError, false);
});

test("an answer this server sent does not mean the owner saw the missed call", async () => {
  const { store, call, arrive } = await setup();
  const missed = msg({ id: "R2", chat: PN, ts: T + 30, message: null });
  missed.messageStubType = WAMessageStubType.CALL_MISSED_VOICE;
  arrive(hi("R1"), missed, hi("R3", T + 60, { fromMe: true }));
  store.db
    .prepare("INSERT INTO proposals(id, chat_jid, text, created_at, expires_at, status, sent_id) VALUES ('p1', ?, 'hoi', ?, ?, 'verstuurd', 'R3')")
    .run(PN, T, T);
  assert.match((await call({ chat: PN, laatste_bericht_id: "R3" })).text, /niet kan tonen/);
  arrive(hi("R4", T + 90, { fromMe: true }));
  assert.equal((await call({ chat: PN, laatste_bericht_id: "R4" })).isError, false);
});

test("the vault locks right after both changes: the answer says they went through", async () => {
  const s = await setup({ onModify: (_c, n) => n === 2 && s.wa.detach() });
  s.arrive(hi("S1"));
  const r = await s.call({ chat: PN, laatste_bericht_id: "S1" });
  assert.deepEqual([r.json.gelukt, r.json.op_gelezen_gezet, r.json.gearchiveerd], [false, true, true]);
  assert.match(r.json.melding, /gedaan, maar niet meer te controleren/);
});

test("a message delivered late, with an earlier time, counts as not read yet", async (t) => {
  const { calls, call, arrive } = await setup();
  const failed = msg({ id: "N1", chat: PN, ts: T + 30, message: null });
  failed.messageStubType = WAMessageStubType.CIPHERTEXT;
  arrive(failed, hi("N2", T + 60));
  // The sender's phone sent it again: readable now, above N2 in the chat.
  arrive(hi("N1", T + 30));
  assert.match((await call({ chat: PN, laatste_bericht_id: "N2" })).text, /eerder tijdstip.*niets gewijzigd/);
  assert.equal(calls.length, 0);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  assert.equal((await call({ chat: PN, laatste_bericht_id: "N2" })).isError, false);
});

test("messages still coming in from the backlog after connecting hold it up", async (t) => {
  const { wa, calls, call } = await setup();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  wa.onMessages([hi("O1")], "append");
  assert.match((await call({ chat: PN, laatste_bericht_id: "O1" })).text, /haalt nog berichten op/);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(16_000);
  assert.equal((await call({ chat: PN, laatste_bericht_id: "O1" })).isError, false);
});

test("the vault locks during a change: the answer still says what was done", async () => {
  const s = await setup({ onModify: (_c, n) => n === 1 && s.wa.detach() });
  s.arrive(hi("P1"));
  const r = await s.call({ chat: PN, laatste_bericht_id: "P1" });
  assert.equal(r.isError, true);
  assert.deepEqual([r.json.op_gelezen_gezet, r.json.gearchiveerd], [true, false]);
  assert.match(r.json.melding, /kluis is vergrendeld.*half uitgevoerd/);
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
  assert.deepEqual(steps(calls), [["archive", false], ["markRead", false]]);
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
  assert.match(none.json.melding, /niet bevestigd door WhatsApp \(Timed Out\)/);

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
  wa.caughtUpAt = null;
  assert.match((await call({ chat: PN, laatste_bericht_id: "I1" })).text, /haalt nog berichten op/);
  wa.caughtUpAt = Date.now() - 60_000;
  wa.state = "opnieuw_verbinden";
  assert.match((await call({ chat: PN, laatste_bericht_id: "I1" })).text, /niet verbonden/);
  assert.equal(calls.length, 0);
});

test("a connection counts as caught up only after WhatsApp handed over what was waiting", async () => {
  const { wa } = await setup();
  wa.sock = null;
  const update = (u: object) => (wa as unknown as { onConnection(u: object): void }).onConnection(u);
  update({ connection: "connecting", receivedPendingNotifications: false });
  assert.equal(wa.caughtUpAt, null);
  update({ connection: "open" });
  assert.equal(wa.caughtUpAt, null);
  update({ receivedPendingNotifications: true });
  assert.ok(wa.caughtUpAt);
  update({ connection: "close" });
  assert.equal(wa.caughtUpAt, null);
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
