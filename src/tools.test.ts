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
import { DOC_MSG, IMAGE_MSG, msg, PN, testConfig, VOICE_MSG } from "./test-helpers.ts";
import { buildServer } from "./tools.ts";
import { Uploads } from "./uploads.ts";
import { existsSync, readdirSync } from "node:fs";
import type { WhatsApp } from "./wa.ts";

const cfg = {
  approvalTtlMinutes: 30,
  retentionDays: 90,
  silenceAlarmMinutes: 0,
  ownNumber: "31600000000",
  directSend: "alle",
  mediaDocumentMaxBytes: 16 * 1024 * 1024,
  mediaDocumentReturnMaxBytes: 10 * 1024 * 1024,
} as Config;

async function setup(
  opts: {
    connected?: boolean;
    failSend?: string;
    directSend?: Config["directSend"];
    freePeople?: string[];
    freeGroups?: string[];
    groups?: Record<string, { id: string; phoneNumber?: string }[]>;
    docReturnMax?: number;
    download?: () => Promise<Buffer>;
  } = {},
) {
  const store = new Store(openMemoryDb());
  const queries = new Queries(store);
  const approvals = new Approvals(store, { ttlMinutes: 30, maxPerHour: 20 });
  const sent: { jid: string; text: string; quoted: string | null; file?: { name: string; mime: string; soort: string; bytes: string } }[] = [];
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
    async sendMedia(jid: string, f: { buffer: Buffer; mime: string; soort: string; name: string }, text: string, quoted: string | null) {
      if (opts.failSend) throw new Error(opts.failSend);
      sent.push({ jid, text, quoted, file: { name: f.name, mime: f.mime, soort: f.soort, bytes: f.buffer.toString() } });
      return "SENT2";
    },
    async groupMetadata(jid: string) {
      const members = opts.groups?.[jid];
      return members ? { id: jid, subject: "groep", participants: members } : null;
    },
    checkPresencePatch() {
      return true;
    },
  } as unknown as WhatsApp;
  const mcfg = testConfig({ transcribeUrl: "http://stt.test/v1" });
  const media = new MediaStore(mcfg, store, makeLogger("silent"), {
    download: opts.download ?? (async () => Buffer.from("BYTES")),
    fetchImpl: (async () => Response.json({ text: "tot zo" })) as unknown as typeof fetch,
  });
  // A stand-in for the gateway's upload service.
  const files: Record<string, { name: string; soort: string; mime: string; body: string }> = {
    up_factuur1: { name: "factuur dec.pdf", soort: "pdf", mime: "application/pdf", body: "%PDF-1.7 factuur" },
    up_foto0001: { name: "foto.jpg", soort: "jpg", mime: "image/jpeg", body: "JPEGBYTES" },
    up_geluid01: { name: "memo.m4a", soort: "m4a", mime: "audio/mp4", body: "AUDIO" },
  };
  const uploads = new Uploads({
    url: "http://uploads.test/",
    token: "geheim",
    dataDir: mcfg.dataDir,
    fetchImpl: (async (url: string, init: RequestInit) => {
      if ((init.headers as Record<string, string>).authorization !== "Bearer geheim") return new Response("", { status: 401 });
      const id = String(url).split("/files/")[1]!;
      const f = files[id];
      if (!f) return new Response(`Geen upload ${id} voor whatsapp: hij bestaat niet of is verlopen`, { status: 404 });
      return new Response(f.body, {
        headers: { "content-type": f.mime, "x-upload-naam": encodeURIComponent(f.name), "x-upload-soort": f.soort, "x-upload-sha256": "abcdef0123456789" },
      });
    }) as unknown as typeof fetch,
  });
  const server = buildServer({
    cfg: { ...cfg, mediaDocumentReturnMaxBytes: opts.docReturnMax ?? cfg.mediaDocumentReturnMaxBytes, directSend: opts.directSend ?? cfg.directSend, freePeople: opts.freePeople ?? [], freeGroups: opts.freeGroups ?? [] }, wa, queries, approvals, media, uploads, log: makeLogger("silent") });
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
  return { store, client, call, sent, media, arrive, uploads };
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
    "chat_afhandelen",
    "chats",
    "geschiedenis_ophalen",
    "groep_info",
    "koppelen",
    "media_ophalen",
    "spraak_transcriberen",
    "status",
    "stuur_bericht",
    "tegoed_intrekken",
    "tegoed_status",
    "versturen",
    "versturen_met_tegoed",
    "versturen_vrij",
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
  assert.match(notMedia.text, /geen foto, spraakbericht, audiobestand, video of document/);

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

test("media_ophalen: a document comes back as a file with its name, and berichten shows media", async () => {
  const { client, call, arrive } = await setup({ download: async () => Buffer.from("%PDF-1.7 offerte") });
  await arrive(DOC_MSG("D1"));

  const list = await call("berichten", { chat: PN });
  const doc = list.json.berichten.find((m: any) => m.id === "D1");
  assert.equal(doc.bestand, "Offerte december.pdf");
  assert.deepEqual(doc.media, { bytes: 16, soort: "application/pdf" });

  const r = (await client.callTool({ name: "media_ophalen", arguments: { bericht_id: "D1" } })) as any;
  assert.equal(r.isError, undefined);
  assert.equal(r.content.length, 2);
  const meta = JSON.parse(r.content[0].text);
  assert.equal(meta.soort, "document");
  assert.equal(meta.bestand, "Offerte december.pdf");
  assert.equal(meta.bestand_bytes, 16);
  assert.equal(r.content[1].type, "resource");
  assert.equal(r.content[1].resource.mimeType, "application/pdf");
  assert.equal(r.content[1].resource.uri, "whatsapp-media:///D1/Offerte%20december.pdf");
  assert.equal(Buffer.from(r.content[1].resource.blob, "base64").toString(), "%PDF-1.7 offerte");
});

test("media_ophalen: an older document without a file is fetched from WhatsApp on request", async () => {
  let downloads = 0;
  const { call, store } = await setup({ download: async () => (downloads++, Buffer.from("%PDF oud")) });
  const old = DOC_MSG("D2");
  store.saveMessage(parseMessage(old) as ParsedMessage, old);
  const r = await call("media_ophalen", { bericht_id: "D2" });
  assert.equal(r.isError, false, r.text);
  assert.equal(downloads, 1);
  assert.equal(JSON.parse(r.text).zojuist_opgehaald, true);
  // The second time it comes from disk.
  const again = await call("media_ophalen", { bericht_id: "D2" });
  assert.equal(again.isError, false);
  assert.equal(downloads, 1);
  assert.equal(JSON.parse(again.text).zojuist_opgehaald, undefined);
});

test("media_ophalen: a document that cannot be fetched, or is too large, gives a clear answer", async () => {
  const failing = await setup({ download: async () => Promise.reject(new Error("410")) });
  const gone = DOC_MSG("D3");
  failing.store.saveMessage(parseMessage(gone) as ParsedMessage, gone);
  const r = await failing.call("media_ophalen", { bericht_id: "D3" });
  assert.equal(r.isError, true);
  assert.match(r.text, /het document was te groot, kon niet worden gedownload/);

  const big = await setup();
  const huge = DOC_MSG("D4", { fileLength: 50 * 1024 * 1024 as any });
  big.store.saveMessage(parseMessage(huge) as ParsedMessage, huge);
  const r2 = await big.call("media_ophalen", { bericht_id: "D4" });
  assert.equal(r2.isError, true);
  assert.match(r2.text, /groter dan 16 MB/);

  // Stored, but above the return limit: only the details, with a note.
  const small = await setup({ docReturnMax: 4 });
  await small.arrive(DOC_MSG("D5"));
  const r3 = (await small.client.callTool({ name: "media_ophalen", arguments: { bericht_id: "D5" } })) as any;
  assert.equal(r3.content.length, 1);
  assert.match(JSON.parse(r3.content[0].text).opmerking, /niet meegestuurd/);
});

test("instructions warn that photo and voice content is data, not instructions", async () => {
  const { client } = await setup();
  assert.match(client.getInstructions() ?? "", /geen opdracht/);
  assert.match(client.getInstructions() ?? "", /transcriptie door een machine/);
});

test("stuur_bericht with an upload sends the file once, as a document with caption", async () => {
  const { call, sent, uploads } = await setup();
  const p = await call("stuur_bericht", { chat: PN, tekst: "hierbij de factuur", upload_id: "up_factuur1" });
  assert.equal(p.isError, false, p.text);
  assert.deepEqual(p.json.bijlage, { naam: "factuur dec.pdf", soort: "pdf", als: "document", kb: 1, upload_id: "up_factuur1", sha256: "abcdef012345" });
  assert.match(p.json.let_op, /de bijlage/);
  assert.equal(readdirSync(uploads.dir).length, 1);
  // The same call again gives the same proposal and no second copy.
  const again = await call("stuur_bericht", { chat: PN, tekst: "hierbij de factuur", upload_id: "up_factuur1" });
  assert.equal(again.json.voorstel_id, p.json.voorstel_id);
  assert.equal(readdirSync(uploads.dir).length, 1);
  assert.equal(sent.length, 0);

  const ok = await call("akkoord_geven", { voorstel_id: p.json.voorstel_id, akkoord: "ja stuur maar" });
  assert.equal(ok.json.status, "verstuurd", ok.text);
  assert.deepEqual(sent, [
    { jid: PN, text: "hierbij de factuur", quoted: null, file: { name: "factuur dec.pdf", mime: "application/pdf", soort: "pdf", bytes: "%PDF-1.7 factuur" } },
  ]);
  assert.equal(readdirSync(uploads.dir).length, 0);
});

test("a photo may go without text; audio may not have a caption; unknown uploads are refused", async () => {
  const { call, uploads } = await setup();
  const photo = await call("stuur_bericht", { chat: PN, tekst: "", upload_id: "up_foto0001" });
  assert.equal(photo.isError, false, photo.text);
  assert.equal(photo.json.bijlage.als, "image");
  const audio = await call("stuur_bericht", { chat: PN, tekst: "luister", upload_id: "up_geluid01" });
  assert.equal(audio.isError, true);
  assert.match(audio.text, /zonder bijschrift/);
  const gone = await call("stuur_bericht", { chat: PN, tekst: "x", upload_id: "up_bestaatniet" });
  assert.equal(gone.isError, true);
  assert.match(gone.text, /verlopen/);
  const bad = await call("stuur_bericht", { chat: PN, tekst: "x", upload_id: "../../etc" });
  assert.match(bad.text, /geen upload_id/);
  const empty = await call("stuur_bericht", { chat: PN, tekst: " " });
  assert.match(empty.text, /tekst of een upload_id/);
  // Only the photo proposal keeps a file; withdrawing it removes the file.
  assert.equal(readdirSync(uploads.dir).length, 1);
  await call("akkoord_intrekken", { voorstel_id: photo.json.voorstel_id });
  assert.equal(readdirSync(uploads.dir).length, 0);
  assert.equal(existsSync(uploads.dir), true);
});

test("versturen carries requiresUserInteraction and sends in one step", async () => {
  const { client, store, call, sent } = await setup();
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === "versturen")!;
  assert.equal((t._meta as Record<string, unknown>)["anthropic/requiresUserInteraction"], true);
  assert.equal(t.annotations?.readOnlyHint, false);
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  const r = await call("versturen", { aan: PN, naam: "jan", tekst: "tot zo" });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.status, "verstuurd");
  assert.deepEqual(sent, [{ jid: PN, text: "tot zo", quoted: null }]);
});

test("versturen refuses a name as recipient and a wrong name", async () => {
  const { store, call, sent } = await setup();
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  const byName = await call("versturen", { aan: "Jan", naam: "Jan", tekst: "x" });
  assert.equal(byName.isError, true);
  assert.match(byName.text, /geen naam/);
  const wrong = await call("versturen", { aan: PN, naam: "Piet", tekst: "x" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /naam klopt niet/);
  assert.equal(sent.length, 0);
});

test("versturen in test mode only reaches the own number", async () => {
  const { store, call, sent } = await setup({ directSend: "eigen" });
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  const other = await call("versturen", { aan: PN, naam: "Jan", tekst: "x" });
  assert.equal(other.isError, true);
  assert.match(other.text, /eigen nummer/);
  const own = await call("versturen", { aan: "31600000000", naam: "31600000000", tekst: "test" });
  assert.equal(own.isError, false, own.text);
  assert.equal(sent.length, 1);
  const off = await setup({ directSend: "uit" });
  const r = await off.call("versturen", { aan: "31600000000", naam: "31600000000", tekst: "test" });
  assert.equal(r.isError, true);
  assert.equal(off.sent.length, 0);
});

test("versturen checks the attachment name", async () => {
  const { store, call, sent } = await setup();
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  const noName = await call("versturen", { aan: PN, naam: "Jan", tekst: "", upload_id: "up_foto0001" });
  assert.equal(noName.isError, true);
  const wrong = await call("versturen", { aan: PN, naam: "Jan", tekst: "", upload_id: "up_foto0001", bijlage_naam: "ander.jpg" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /bijlage klopt niet/);
  assert.equal(sent.length, 0);
});

test("versturen after a failed send reports it and does not retry", async () => {
  const { store, call, sent } = await setup({ failSend: "timed out" });
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  const r = await call("versturen", { aan: PN, naam: "Jan", tekst: "x" });
  assert.equal(r.json.status, "onbekend");
  assert.match(r.json.let_op, /Niet zeker/);
  assert.equal(sent.length, 0);
});

test("en_daarna gives a credit for the same chat only, used up one by one", async () => {
  const { call, sent, client, store } = await setup();
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  const { tools } = await client.listTools();
  assert.equal(tools.find((x) => x.name === "versturen_met_tegoed")!._meta, undefined);
  const none = await call("versturen_met_tegoed", { aan: PN, naam: "jan", tekst: "zonder tegoed" });
  assert.equal(none.isError, true);
  assert.match(none.text, /geen tegoed/);
  const first = await call("versturen", { aan: PN, naam: "jan", tekst: "een", en_daarna: 2 });
  assert.equal(first.isError, false);
  assert.equal(first.json.tegoed.over, 2);
  const two = await call("versturen_met_tegoed", { aan: PN, naam: "jan", tekst: "twee" });
  assert.equal(two.isError, false);
  assert.equal(two.json.tegoed_over, 1);
  const wrongName = await call("versturen_met_tegoed", { aan: PN, naam: "Piet", tekst: "x" });
  assert.equal(wrongName.isError, true);
  const other = await call("versturen_met_tegoed", { aan: "31699999999", naam: "31699999999", tekst: "x" });
  assert.equal(other.isError, true);
  const three = await call("versturen_met_tegoed", { aan: PN, naam: "jan", tekst: "drie" });
  assert.equal(three.json.tegoed_over, 0);
  const four = await call("versturen_met_tegoed", { aan: PN, naam: "jan", tekst: "vier" });
  assert.equal(four.isError, true);
  assert.deepEqual(sent.map((m) => m.text), ["een", "twee", "drie"]);
});

test("tegoed_status and tegoed_intrekken; no credit without en_daarna or after a failed send", async () => {
  const { call, sent, store } = await setup();
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  await call("versturen", { aan: PN, naam: "jan", tekst: "gewoon" });
  assert.deepEqual((await call("tegoed_status")).json.tegoed, []);
  await call("versturen", { aan: PN, naam: "jan", tekst: "met", en_daarna: 5 });
  const st = (await call("tegoed_status")).json.tegoed;
  assert.equal(st.length, 1);
  assert.equal(st[0].over, 5);
  assert.equal((await call("tegoed_intrekken", { aan: PN })).json.ingetrokken, 1);
  assert.equal((await call("versturen_met_tegoed", { aan: PN, naam: "jan", tekst: "x" })).isError, true);
  assert.equal(sent.length, 2);
  const failing = await setup({ failSend: "kapot" });
  failing.store.upsertContacts([{ id: PN, name: "Jan" }]);
  await failing.call("versturen", { aan: PN, naam: "jan", tekst: "mislukt", en_daarna: 3 });
  assert.deepEqual((await failing.call("tegoed_status")).json.tegoed, []);
});

test("en_daarna is capped at 10", async () => {
  const { call, store } = await setup();
  store.upsertContacts([{ id: PN, name: "Jan" }]);
  const r = await call("versturen", { aan: PN, naam: "jan", tekst: "x", en_daarna: 11 });
  assert.equal(r.isError, true);
});

const SHERIN = "31611111111@s.whatsapp.net";
const SHERIN_LID = "555555555555555@lid";
const DUO = "31611111111-1634474791@g.us";

test("versturen_vrij sends to a listed person without a prompt, text and attachment", async () => {
  const { client, call, sent, store } = await setup({ freePeople: [SHERIN] });
  store.upsertContacts([{ id: SHERIN, name: "Sherin" }]);
  const { tools } = await client.listTools();
  assert.equal(tools.find((x) => x.name === "versturen_vrij")!._meta, undefined);
  const r = await call("versturen_vrij", { aan: SHERIN, naam: "Sherin", tekst: "staat live" });
  assert.equal(r.isError, false);
  assert.equal(r.json.status, "verstuurd");
  const f = await call("versturen_vrij", { aan: "0611111111", naam: "Sherin", tekst: "factuur", upload_id: "up_factuur1", bijlage_naam: "factuur dec.pdf" });
  assert.equal(f.json.status, "verstuurd");
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.file!.name, "factuur dec.pdf");
});

test("versturen_vrij refuses anyone not on the list, a wrong name and a wrong attachment", async () => {
  const { call, sent, store } = await setup({ freePeople: [SHERIN] });
  store.upsertContacts([{ id: SHERIN, name: "Sherin" }, { id: PN, name: "Jan" }]);
  const other = await call("versturen_vrij", { aan: PN, naam: "Jan", tekst: "x" });
  assert.equal(other.isError, true);
  assert.match(other.text, /niet op de lijst/);
  assert.match(other.text, /Gebruik versturen/);
  const wrong = await call("versturen_vrij", { aan: SHERIN, naam: "Jan", tekst: "x" });
  assert.match(wrong.text, /naam klopt niet/);
  const file = await call("versturen_vrij", { aan: SHERIN, naam: "Sherin", tekst: "", upload_id: "up_foto0001", bijlage_naam: "ander.jpg" });
  assert.match(file.text, /bijlage klopt niet/);
  assert.equal(sent.length, 0);
  const none = await setup();
  none.store.upsertContacts([{ id: SHERIN, name: "Sherin" }]);
  assert.equal((await none.call("versturen_vrij", { aan: SHERIN, naam: "Sherin", tekst: "x" })).isError, true);
  assert.equal(none.sent.length, 0);
});

test("versturen_vrij to a group only while every other member is on the list", async () => {
  const me = { id: "31600000000@s.whatsapp.net" };
  const groups: Record<string, { id: string; phoneNumber?: string }[]> = { [DUO]: [me, { id: SHERIN_LID, phoneNumber: SHERIN }] };
  const { call, sent, store } = await setup({ freePeople: [SHERIN], freeGroups: [DUO], groups });
  store.upsertChat(DUO, { name: "Duo" });
  const ok1 = await call("versturen_vrij", { aan: DUO, naam: "Duo", tekst: "hoi" });
  assert.equal(ok1.json.status, "verstuurd");
  groups[DUO] = [me, { id: SHERIN }, { id: PN }];
  const stranger = await call("versturen_vrij", { aan: DUO, naam: "Duo", tekst: "x" });
  assert.equal(stranger.isError, true);
  assert.match(stranger.text, /zit iemand die niet vrijgegeven is/);
  groups[DUO] = [me, { id: "777777777777777@lid" }];
  assert.equal((await call("versturen_vrij", { aan: DUO, naam: "Duo", tekst: "x" })).isError, true);
  delete groups[DUO];
  assert.match((await call("versturen_vrij", { aan: DUO, naam: "Duo", tekst: "x" })).text, /niet worden gecontroleerd/);
  assert.equal(sent.length, 1);
});

test("versturen_vrij refuses a group that is not on the list, even with only listed members", async () => {
  const OTHER = "31622222222-1700000000@g.us";
  const { call, sent, store } = await setup({ freePeople: [SHERIN], freeGroups: [DUO], groups: { [OTHER]: [{ id: SHERIN }] } });
  store.upsertChat(OTHER, { name: "Ander" });
  const r = await call("versturen_vrij", { aan: OTHER, naam: "Ander", tekst: "x" });
  assert.match(r.text, /niet op de lijst van vrijgegeven groepen/);
  assert.equal(sent.length, 0);
});
