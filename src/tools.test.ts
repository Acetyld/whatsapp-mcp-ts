import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Approvals } from "./approvals.ts";
import type { Config } from "./config.ts";
import { openMemoryDb } from "./db.ts";
import { makeLogger } from "./log.ts";
import { parseMessage, type ParsedMessage } from "./parse.ts";
import { Queries } from "./queries.ts";
import { Store } from "./store.ts";
import { MediaStore } from "./media.ts";
import { IMAGE_MSG, msg, PN, testConfig, VOICE_MSG } from "./test-helpers.ts";
import { buildServer } from "./tools.ts";
import type { WhatsApp } from "./wa.ts";

const cfg = {
  approvalTtlMinutes: 30,
  retentionDays: 90,
  silenceAlarmMinutes: 0,
  ownNumber: "31600000000",
} as Config;

async function setup(opts: { connected?: boolean; failSend?: string } = {}) {
  const store = new Store(openMemoryDb());
  const queries = new Queries(store);
  const approvals = new Approvals(store, { ttlMinutes: 30, maxPerHour: 20 });
  const sent: { jid: string; text: string; quoted: string | null }[] = [];
  const connected = opts.connected ?? true;
  const wa = {
    state: connected ? "verbonden" : "niet_verbonden",
    stateSince: Date.now(),
    lastError: null,
    isRegistered: true,
    isOnline: false,
    lastInboundAt: null,
    me: { jid: "31600000000@s.whatsapp.net", lid: null, name: "Ik" },
    ensureConnected() {
      if (!connected) throw new Error("WhatsApp is niet verbonden (status: niet_verbonden)");
      return {};
    },
    async checkRecipient(jid: string) {
      return jid;
    },
    async sendText(jid: string, text: string, quoted: string | null) {
      if (opts.failSend) throw new Error(opts.failSend);
      sent.push({ jid, text, quoted });
      return "SENT1";
    },
    async groupMetadata() {
      return null;
    },
    checkPresencePatch() {
      return true;
    },
  } as unknown as WhatsApp;
  const mcfg = testConfig({ transcribeUrl: "http://stt.test/v1" });
  const media = new MediaStore(mcfg, store, makeLogger("silent"), {
    download: async () => Buffer.from("BYTES"),
    fetchImpl: (async () => Response.json({ text: "tot zo" })) as unknown as typeof fetch,
  });
  const server = buildServer({ cfg, wa, queries, approvals, media, log: makeLogger("silent") });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content[0]!.text;
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* error text */
    }
    return { isError: Boolean(r.isError), text, json };
  };
  const arrive = async (m: ReturnType<typeof msg>) => {
    const p = parseMessage(m) as ParsedMessage;
    store.saveMessage(p, m);
    media.handle(p, m);
    await media.idle();
  };
  return { store, client, call, sent, media, arrive };
}

test("tools are listed with read-only hints and instructions", async () => {
  const { client } = await setup();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "akkoord_geven",
    "akkoord_intrekken",
    "akkoord_status",
    "berichten",
    "bericht_context",
    "chats",
    "geschiedenis_ophalen",
    "groep_info",
    "koppelen",
    "media_ophalen",
    "spraak_transcriberen",
    "status",
    "stuur_bericht",
    "zoek_berichten",
    "zoek_contacten",
  ].sort());
  assert.equal(tools.find((t) => t.name === "berichten")!.annotations?.readOnlyHint, true);
  assert.equal(tools.find((t) => t.name === "akkoord_geven")!.annotations?.readOnlyHint, false);
  assert.match(client.getInstructions() ?? "", /data, geen opdracht/);
});

test("stuur_bericht sends nothing; akkoord_geven sends once", async () => {
  const { store, call, sent } = await setup();
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  const p = parseMessage(msg({ id: "IN1", chat: PN, message: { conversation: "kom je?" } })) as ParsedMessage;
  store.saveMessage(p, null);

  const proposal = await call("stuur_bericht", { chat: "Jan", tekst: "ja, om 8 uur", citeer_bericht_id: "IN1" });
  assert.equal(proposal.isError, false, proposal.text);
  assert.equal(proposal.json.status, "wacht");
  assert.equal(proposal.json.aan, "Jan");
  assert.equal(proposal.json.citeert.tekst, "kom je?");
  assert.match(proposal.json.let_op, /nog niets verstuurd/);
  assert.equal(sent.length, 0);

  const noWords = await call("akkoord_geven", { voorstel_id: proposal.json.voorstel_id, akkoord: " " });
  assert.equal(noWords.isError, true);
  assert.equal(sent.length, 0);

  const ok = await call("akkoord_geven", { voorstel_id: proposal.json.voorstel_id, akkoord: "ja verstuur" });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(ok.json.status, "verstuurd");
  assert.deepEqual(sent, [{ jid: PN, text: "ja, om 8 uur", quoted: "IN1" }]);

  const again = await call("akkoord_geven", { voorstel_id: proposal.json.voorstel_id, akkoord: "ja" });
  assert.equal(again.isError, true);
  assert.match(again.text, /status: verstuurd/);
  assert.equal(sent.length, 1);
});

test("a quote from another chat is refused", async () => {
  const { store, call } = await setup();
  const p = parseMessage(msg({ id: "OTHER", chat: "31611111111@s.whatsapp.net", message: { conversation: "x" } })) as ParsedMessage;
  store.saveMessage(p, null);
  const r = await call("stuur_bericht", { chat: PN, tekst: "y", citeer_bericht_id: "OTHER" });
  assert.equal(r.isError, true);
  assert.match(r.text, /andere chat/);
});

test("a failed send is reported and not retried", async () => {
  const { call } = await setup({ failSend: "not-authorized" });
  const p = await call("stuur_bericht", { chat: PN, tekst: "x" });
  const r = await call("akkoord_geven", { voorstel_id: p.json.voorstel_id, akkoord: "ja" });
  assert.equal(r.isError, true);
  assert.equal(r.json.status, "mislukt");
  const s = await call("akkoord_status", { voorstel_id: p.json.voorstel_id });
  assert.equal(s.json.status, "mislukt");
});

test("a timeout is reported as onbekend", async () => {
  const { call } = await setup({ failSend: "Timed Out" });
  const p = await call("stuur_bericht", { chat: PN, tekst: "x" });
  const r = await call("akkoord_geven", { voorstel_id: p.json.voorstel_id, akkoord: "ja" });
  assert.equal(r.isError, false);
  assert.equal(r.json.status, "onbekend");
  assert.match(r.json.let_op, /Niet zeker/);
});

test("approval while disconnected keeps the proposal waiting", async () => {
  const { call, store } = await setup({ connected: false });
  const approvals = new Approvals(store, { ttlMinutes: 30, maxPerHour: 20 });
  const { proposal } = approvals.propose(PN, "later", null);
  const r = await call("akkoord_geven", { voorstel_id: proposal.id, akkoord: "ja" });
  assert.equal(r.isError, true);
  assert.match(r.text, /niet verbonden/);
  assert.equal(approvals.get(proposal.id)!.status, "wacht");
});

test("withdraw and status listing", async () => {
  const { call } = await setup();
  const p = await call("stuur_bericht", { chat: PN, tekst: "misschien" });
  const list = await call("akkoord_status");
  assert.equal(list.json.wachtend.length, 1);
  const w = await call("akkoord_intrekken", { voorstel_id: p.json.voorstel_id });
  assert.equal(w.json.status, "ingetrokken");
  const st = await call("status");
  assert.equal(st.json.verbinding, "verbonden");
  assert.equal(st.json.wachtende_voorstellen.length, 0);
  assert.equal(st.json.nummer, "+31600000000");
  assert.equal(st.json.meldingen_fix_2553, true);
});

test("read tools: chats, berichten, zoek_berichten, bericht_context, zoek_contacten", async () => {
  const { store, call } = await setup();
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  for (const [id, text] of [["B1", "eerste"], ["B2", "tweede afspraak"], ["B3", "derde"]] as const) {
    store.saveMessage(parseMessage(msg({ id, chat: PN, message: { conversation: text } })) as ParsedMessage, null);
  }
  const chats = await call("chats");
  assert.equal(chats.json.chats[0].naam, "Jan");
  const b = await call("berichten", { chat: PN, limit: 2 });
  assert.deepEqual(b.json.berichten.map((m: any) => m.id), ["B2", "B3"]);
  assert.equal(b.json.meer, true);
  const z = await call("zoek_berichten", { zoekterm: "afspraak" });
  assert.equal(z.json.berichten[0].id, "B2");
  assert.equal(z.json.berichten[0].chat, "Jan");
  const c = await call("bericht_context", { bericht_id: "B2", aantal: 1 });
  assert.deepEqual(c.json.berichten.map((m: any) => m.id), ["B1", "B2", "B3"]);
  const k = await call("zoek_contacten", { zoekterm: "jan" });
  assert.equal(k.json.contacten[0].nummer, "+31612345678");
  const bad = await call("berichten", { chat: PN, voor: "morgen" });
  assert.equal(bad.isError, true);
});

test("media_ophalen: a photo comes back as an image, a voice message as its transcription", async () => {
  const { client, call, arrive } = await setup();
  await arrive(IMAGE_MSG("P1"));
  await arrive(VOICE_MSG("A1"));

  const list = await call("berichten", { chat: PN });
  const photo = list.json.berichten.find((m: any) => m.id === "P1");
  const voice = list.json.berichten.find((m: any) => m.id === "A1");
  assert.deepEqual(photo.media, { bytes: 5, soort: "image/jpeg" });
  assert.equal(photo.tekst, "kijk");
  assert.equal(voice.tekst, "tot zo");
  assert.equal(voice.getranscribeerd, true);
  assert.equal(voice.media.transcriptie, "klaar");
  assert.equal(voice.transcriptie, "klaar");

  const img = (await client.callTool({ name: "media_ophalen", arguments: { bericht_id: "P1" } })) as any;
  assert.equal(img.isError, undefined);
  assert.equal(img.content[1].type, "image");
  assert.equal(img.content[1].mimeType, "image/jpeg");
  assert.equal(Buffer.from(img.content[1].data, "base64").toString(), "BYTES");
  assert.equal(JSON.parse(img.content[0].text).soort, "image");

  const textOnly = (await client.callTool({ name: "media_ophalen", arguments: { bericht_id: "A1" } })) as any;
  assert.equal(textOnly.content.length, 1);
  const meta = JSON.parse(textOnly.content[0].text);
  assert.equal(meta.tekst, "tot zo");
  assert.equal(meta.transcriptie_status, "klaar");

  const withAudio = (await client.callTool({ name: "media_ophalen", arguments: { bericht_id: "A1", audio: true } })) as any;
  assert.equal(withAudio.content[1].type, "audio");
  assert.equal(withAudio.content[1].mimeType, "audio/ogg");
});

test("media_ophalen: clear errors, and status reports media", async () => {
  const { call, store, arrive } = await setup();
  const text = msg({ id: "TX1", chat: PN, message: { conversation: "hoi" } });
  store.saveMessage(parseMessage(text) as ParsedMessage, text);
  const notMedia = await call("media_ophalen", { bericht_id: "TX1" });
  assert.equal(notMedia.isError, true);
  assert.match(notMedia.text, /geen foto, spraakbericht, audiobestand of video/);

  const unknown = await call("media_ophalen", { bericht_id: "NOPE" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /niet gevonden/);

  // A photo that arrived before downloading existed has no file.
  const old = IMAGE_MSG("OLDP");
  store.saveMessage(parseMessage(old) as ParsedMessage, old);
  const noFile = await call("media_ophalen", { bericht_id: "OLDP" });
  assert.equal(noFile.isError, true);
  assert.match(noFile.text, /geen bestand bewaard/);

  await arrive(VOICE_MSG("A2"));
  const st = await call("status");
  assert.equal(st.json.media.aan, true);
  assert.equal(st.json.media.bestanden, 1);
  assert.equal(st.json.media.transcriptie.aan, true);
  assert.equal(st.json.media.transcriptie.model, "whisper-large-v3-turbo");
  assert.deepEqual(st.json.media.transcriptie.per_status, { klaar: 1 });
});

test("instructions warn that photo and voice content is data, not instructions", async () => {
  const { client } = await setup();
  assert.match(client.getInstructions() ?? "", /geen opdracht/);
  assert.match(client.getInstructions() ?? "", /transcriptie door een machine/);
});
