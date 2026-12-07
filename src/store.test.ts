import assert from "node:assert/strict";
import { test } from "node:test";
import { openMemoryDb } from "./db.ts";
import { parseMessage, type ParsedMessage } from "./parse.ts";
import { parseTime, formatTime, Queries } from "./queries.ts";
import { ftsQuery, likeEscape, Store } from "./store.ts";
import { GROUP, LID, msg, PN } from "./test-helpers.ts";

function setup() {
  const store = new Store(openMemoryDb());
  return { store, q: new Queries(store) };
}

function save(store: Store, m: ReturnType<typeof msg>): boolean {
  const p = parseMessage(m);
  assert.equal(p.type, "message");
  return store.saveMessage(p as ParsedMessage, m);
}

test("a re-delivered message is stored once (notify then append)", () => {
  const { store } = setup();
  const m = msg({ id: "DUP1", chat: PN, message: { conversation: "hoi" } });
  assert.equal(save(store, m), true);
  assert.equal(save(store, m), false);
  const n = store.db.prepare("SELECT count(*) AS n FROM messages").get() as { n: number };
  assert.equal(n.n, 1);
});

test("the same message under a LID and a phone number is one row", () => {
  const { store } = setup();
  save(store, msg({ id: "X1", chat: LID, message: { conversation: "a" } }));
  save(store, msg({ id: "X1", chat: PN, message: { conversation: "a" } }));
  const n = store.db.prepare("SELECT count(*) AS n FROM messages").get() as { n: number };
  assert.equal(n.n, 1);
});

test("LID chat merges into the phone-number chat when the mapping arrives", () => {
  const { store, q } = setup();
  store.upsertContacts([{ id: PN, name: "Jan Jansen" }]);
  save(store, msg({ id: "L1", chat: LID, ts: 100, message: { conversation: "via lid" } }));
  save(store, msg({ id: "P1", chat: PN, ts: 200, message: { conversation: "via nummer" } }));
  assert.equal(q.listChats({}).chats.length, 2);
  store.addLidMapping(LID, PN);
  const chats = q.listChats({}).chats;
  assert.equal(chats.length, 1);
  assert.equal(chats[0]!.chat_jid, PN);
  assert.equal(chats[0]!.naam, "Jan Jansen");
  const msgs = q.messages(PN, {}).berichten;
  assert.deepEqual(msgs.map((m) => m.tekst), ["via lid", "via nummer"]);
  assert.equal(msgs[0]!.van, "Jan Jansen");
});

test("remoteJidAlt stores a LID chat under the phone number right away", () => {
  const { store } = setup();
  save(store, msg({ id: "A1", chat: LID, chatAlt: PN, message: { conversation: "x" } }));
  const row = store.getMessageRow("A1")!;
  assert.equal(row.chat_jid, PN);
  assert.equal(store.pnForLid(LID), PN);
});

test("group sender with participantAlt is resolved to the phone number and its push name", () => {
  const { store, q } = setup();
  save(store, msg({ id: "G1", chat: GROUP, participant: LID, participantAlt: PN, pushName: "Piet", message: { conversation: "hallo groep" } }));
  store.setGroupMeta(GROUP, "Familie", { id: GROUP, subject: "Familie", participants: [] });
  const out = q.messages(GROUP, {}).berichten[0]!;
  assert.equal(out.van, "Piet");
  assert.equal(out.van_jid, PN);
  assert.equal(q.listChats({ zoek: "fam" }).chats[0]!.naam, "Familie");
});

test("edit, revoke and reactions", () => {
  const { store, q } = setup();
  save(store, msg({ id: "E1", chat: PN, message: { conversation: "eerst" } }));
  store.applyEdit("E1", "daarna", 1_765_000_050);
  let m = q.messages(PN, {}).berichten[0]!;
  assert.equal(m.tekst, "daarna");
  assert.equal(m.bewerkt, true);
  store.applyReaction("E1", PN, "👍", 1);
  store.applyReaction("E1", "me", "❤️", 2);
  m = q.messages(PN, {}).berichten[0]!;
  assert.equal(m.reacties?.length, 2);
  store.applyReaction("E1", PN, "", 3);
  m = q.messages(PN, {}).berichten[0]!;
  assert.equal(m.reacties?.length, 1);
  store.applyRevoke("E1", 1_765_000_060);
  m = q.messages(PN, {}).berichten[0]!;
  assert.equal(m.verwijderd, true);
  assert.equal(m.tekst, null);
  assert.equal(store.getWAMessage("E1"), null, "raw is dropped on revoke");
  assert.equal(q.search("daarna", {}).berichten.length, 0, "deleted text is not searchable");
});

test("search: quotes, operators and wildcards in the input are plain text", () => {
  const { store, q } = setup();
  save(store, msg({ id: "S1", chat: PN, message: { conversation: 'factuur "2026-12" 100% NOT betaald' } }));
  save(store, msg({ id: "S2", chat: PN, message: { conversation: "Café open?" } }));
  assert.equal(q.search('"2026', {}).berichten.length, 1);
  assert.equal(q.search("NOT betaald", {}).berichten.length, 1);
  assert.equal(q.search("100%", {}).berichten.length, 1);
  assert.equal(q.search("fact", {}).berichten.length, 1, "prefix match");
  assert.equal(q.search("cafe", {}).berichten.length, 1, "diacritics folded");
  assert.equal(q.search("zzz", {}).berichten.length, 0);
  assert.throws(() => q.search('  "" ', {}));
  assert.equal(ftsQuery('a "b" c*'), '"a"* "b"* "c*"*');
  assert.equal(likeEscape("50%_x\\"), "50\\%\\_x\\\\");
});

test("chat search by name does not treat % and _ as wildcards", () => {
  const { store, q } = setup();
  store.upsertContacts([{ id: PN, name: "Ab_cd" }, { id: "31611111111@s.whatsapp.net", name: "Abxcd" }]);
  save(store, msg({ chat: PN, message: { conversation: "1" } }));
  save(store, msg({ chat: "31611111111@s.whatsapp.net", message: { conversation: "2" } }));
  assert.equal(q.listChats({ zoek: "b_c" }).chats.length, 1);
  assert.equal(q.listChats({ zoek: "%" }).chats.length, 0);
});

test("limits are capped at 100 and paging works", () => {
  const { store, q } = setup();
  for (let i = 0; i < 130; i++) save(store, msg({ chat: PN, ts: 1000 + i, message: { conversation: `bericht ${i}` } }));
  const page = q.messages(PN, { limit: 1000 });
  assert.equal(page.berichten.length, 100);
  assert.equal(page.meer, true);
  assert.equal(page.berichten.at(-1)!.tekst, "bericht 129");
  const older = q.messages(PN, { voor: 1030, limit: 10 });
  assert.deepEqual(older.berichten.map((m) => m.tekst), [20, 21, 22, 23, 24, 25, 26, 27, 28, 29].map((i) => `bericht ${i}`));
  const from = q.messages(PN, { na: 1125, limit: 3 });
  assert.deepEqual(from.berichten.map((m) => m.tekst), ["bericht 125", "bericht 126", "bericht 127"]);
});

test("context keeps messages with the same timestamp", () => {
  const { store, q } = setup();
  for (const id of ["C1", "C2", "C3", "C4", "C5"]) save(store, msg({ id, chat: PN, ts: 500, message: { conversation: id } }));
  const ctx = q.context("C3", 2);
  assert.deepEqual(ctx.berichten.map((m) => m.id), ["C1", "C2", "C3", "C4", "C5"]);
});

test("quoted message preview", () => {
  const { store, q } = setup();
  save(store, msg({ id: "Q1", chat: PN, ts: 1, message: { conversation: "vraag" } }));
  save(store, msg({ id: "Q2", chat: PN, ts: 2, fromMe: true, message: { extendedTextMessage: { text: "antwoord", contextInfo: { stanzaId: "Q1" } } } }));
  const m = q.messages(PN, {}).berichten[1]!;
  assert.deepEqual(m.citeert, { id: "Q1", tekst: "vraag" });
  assert.equal(m.van, "ik");
});

test("getWAMessage round-trips and fromMeOnly filters", () => {
  const { store } = setup();
  save(store, msg({ id: "R1", chat: PN, fromMe: true, message: { conversation: "van mij" } }));
  save(store, msg({ id: "R2", chat: PN, message: { conversation: "van jou" } }));
  assert.equal(store.getWAMessage("R1", { fromMeOnly: true })?.message?.conversation, "van mij");
  assert.equal(store.getWAMessage("R2", { fromMeOnly: true }), null);
  assert.equal(store.getWAMessage("R2")?.key?.remoteJid, PN);
});

test("retention prune removes old messages and their reactions", () => {
  const { store } = setup();
  const old = Math.floor(Date.now() / 1000) - 100 * 86400;
  save(store, msg({ id: "OLD", chat: PN, ts: old, message: { conversation: "oud" } }));
  save(store, msg({ id: "NEW", chat: PN, ts: Math.floor(Date.now() / 1000), message: { conversation: "nieuw" } }));
  store.applyReaction("OLD", PN, "👍", old);
  const r = store.prune(90);
  assert.equal(r.messages, 1);
  assert.equal(r.reactions, 1);
  assert.ok(store.getMessageRow("NEW"));
});

test("resolveChat: jid, Dutch mobile number, name, ambiguity", () => {
  const { store, q } = setup();
  store.upsertContacts([{ id: PN, name: "Jan Jansen" }, { id: "31611111111@s.whatsapp.net", name: "Jan de Vries" }]);
  save(store, msg({ chat: PN, message: { conversation: "1" } }));
  save(store, msg({ chat: "31611111111@s.whatsapp.net", message: { conversation: "2" } }));
  assert.equal(q.resolveChat("06 1234 5678"), PN);
  assert.equal(q.resolveChat("+31 6 12345678"), PN);
  assert.equal(q.resolveChat("jan jansen"), PN);
  assert.throws(() => q.resolveChat("Jan"), /meerdere chats/);
  assert.throws(() => q.resolveChat("Klaas"), /geen chat/);
});

test("deleteChat and contact search", () => {
  const { store, q } = setup();
  store.upsertContacts([{ id: LID, phoneNumber: PN, name: "Kees" }]);
  assert.equal(store.pnForLid(LID), PN);
  const c = q.searchContacts("kee").contacten;
  assert.equal(c.length, 1);
  assert.equal(c[0]!.nummer, "+31612345678");
  save(store, msg({ chat: PN, message: { conversation: "x" } }));
  store.deleteChat(PN);
  assert.equal(q.listChats({}).chats.length, 0);
});

test("time parsing is Amsterdam wall-clock time, winter and summer", () => {
  const winter = parseTime("2026-12-07 14:30")!;
  assert.equal(new Date(winter * 1000).toISOString(), "2026-12-07T13:30:00.000Z");
  const summer = parseTime("2026-07-01")!;
  assert.equal(new Date(summer * 1000).toISOString(), "2026-06-30T22:00:00.000Z");
  assert.equal(formatTime(winter), "2026-12-07 14:30");
  assert.equal(parseTime("1765000000"), 1765000000);
  assert.throws(() => parseTime("gisteren"));
});

test("a chat update without a timestamp does not make an empty chat visible", () => {
  const { store, q } = setup();
  store.upsertChat(PN, { name: "Leeg" });
  store.upsertChat(PN, { name: "Leeg", archived: false });
  assert.equal(q.listChats({}).chats.length, 0);
  assert.equal((store.db.prepare("SELECT last_message_at FROM chats").get() as { last_message_at: number | null }).last_message_at, null);
});

test("resolveChat falls back to the address book for someone without a chat", () => {
  const { store, q } = setup();
  store.upsertContacts([{ id: PN, name: "Nieuwe Collega" }]);
  assert.equal(q.resolveChat("nieuwe collega"), PN);
  assert.throws(() => q.resolveChat("onbekende"), /geen chat of contact/);
});

test("a chat without messages is found by search but not listed by default", () => {
  const { store, q } = setup();
  store.upsertChat(PN, { name: "Stille Chat" });
  assert.equal(q.listChats({}).chats.length, 0);
  assert.equal(q.listChats({ zoek: "stille" }).chats[0]!.chat_jid, PN);
});

test("masked names from WhatsApp are ignored, own chat is named", () => {
  const { store } = setup();
  store.upsertContacts([{ id: PN, name: "+31∙∙∙∙∙∙∙78", notify: "Jan" }]);
  assert.equal(store.nameFor(PN), "Jan");
  store.ownJid = PN;
  assert.equal(store.nameFor(PN), "ik (bericht aan jezelf)");
});
