import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { WAMessage, WASocket } from "baileys";
import { EventEmitter } from "node:events";
import pino from "pino";
import sharp from "sharp-voorbeeld";
import { Bewijzen, eenRegel, kort } from "./akkoord.ts";
import { Approvals } from "./approvals.ts";
import { akkoordConfig, type Config } from "./config.ts";
import { openMemoryDb } from "./db.ts";
import { MediaStore } from "./media.ts";
import { Queries } from "./queries.ts";
import { Runtime } from "./runtime.ts";
import { State } from "./state.ts";
import { Store } from "./store.ts";
import { bewijs, Uitkomst, Voorbeeld } from "./test-contract.ts";
import { GROUP, msg, PN, testConfig } from "./test-helpers.ts";
import { buildServer, INSTRUCTIONS } from "./tools.ts";
import { Uploads } from "./uploads.ts";
import { WhatsApp } from "./wa.ts";

const KEY = "k".repeat(40);
const ME = "31600000000@s.whatsapp.net";
const ANN = "31611111111@s.whatsapp.net";
const BOB = "31622222222@s.whatsapp.net";

type Ack = "ja" | "nee" | "geen";
type Member = { id: string; admin?: "admin" | null };

/**
 * The real tools, WhatsApp class and store. Only Baileys' socket is a stand-in: everything on it that is not
 * listed here fails the test, so also a read receipt, "typing" or any other way out.
 */
async function setup(opts: { cfg?: Partial<Config>; ack?: Ack; send?: () => Promise<void>; maxPerHour?: number; ackLate?: boolean } = {}) {
  const cfg = testConfig({ akkoord: { sleutel: KEY, doel: "whatsapp" }, ...opts.cfg });
  const lines: string[] = [];
  const log = pino({ level: "debug" }, new Writable({ write: (c, _e, cb) => (lines.push(String(c)), cb()) }));
  const store = new Store(openMemoryDb());
  const wa = new WhatsApp(cfg, log, State.open(cfg.dataDir));
  wa.attach(store, null);
  wa.me = { jid: ME, lid: null, name: "Ik" };
  store.ownJid = ME;
  const world = {
    members: [{ id: ME }, { id: ANN }, { id: BOB }] as Member[],
    subject: "Bestuur",
    announce: false,
    ack: opts.ack ?? ("ja" as Ack),
    send: opts.send,
  };
  const used: string[] = [];
  const sent: { jid: string; content: Record<string, unknown>; quoted?: WAMessage }[] = [];
  const ws = new EventEmitter();
  const parts: Record<string, unknown> = {
    ws,
    async onWhatsApp(n: string) {
      return [{ jid: `${n}@s.whatsapp.net`, exists: n !== "31699999999" }];
    },
    async groupMetadata(jid: string) {
      return { id: jid, subject: world.subject, announce: world.announce, participants: world.members };
    },
    async sendMessage(jid: string, content: Record<string, unknown>, o: { quoted?: WAMessage }) {
      await world.send?.();
      const id = `OUT${sent.length + 1}`;
      sent.push({ jid, content, quoted: o.quoted });
      if (world.ack !== "geen") ws.emit("CB:ack,class:message", { attrs: { id, from: jid, ...(world.ack === "nee" ? { error: "463" } : {}) } });
      return msg({ id, chat: jid, fromMe: true, message: { conversation: String(content.text ?? content.caption ?? "") } });
    },
    async sendPresenceUpdate(p: string) {
      assert.equal(p, "unavailable");
    },
  };
  wa.sock = new Proxy(parts, {
    get(target, name) {
      used.push(String(name));
      if (!(name in target)) throw new Error(`unexpected use of the socket: ${String(name)}`);
      return target[name as string];
    },
  }) as unknown as WASocket;
  wa.state = "verbonden";
  const files: Record<string, { name: string; soort: string; mime: string; body: Buffer }> = {
    up_factuur1: { name: "factuur dec.pdf", soort: "pdf", mime: "application/pdf", body: Buffer.from("%PDF-1.7 factuur") },
    up_geluid01: { name: "memo.m4a", soort: "m4a", mime: "audio/mp4", body: Buffer.from("AUDIO") },
  };
  const uploads = new Uploads({
    url: "http://uploads.test",
    token: "geheim",
    dataDir: cfg.dataDir,
    fetchImpl: (async (url: string) => {
      const f = files[String(url).split("/files/")[1]!];
      if (!f) return new Response("Geen upload: hij bestaat niet of is verlopen", { status: 404 });
      // The hash header stays the same on purpose: this server has to look at the bytes itself.
      return new Response(new Uint8Array(f.body), {
        headers: { "content-type": f.mime, "x-upload-naam": encodeURIComponent(f.name), "x-upload-soort": f.soort, "x-upload-sha256": "abcdef" },
      });
    }) as unknown as typeof fetch,
  });
  const approvals = new Approvals(store, { ttlMinutes: 30, maxPerHour: opts.maxPerHour ?? 20 });
  // As if the server started a while ago: a proof from before the start is refused.
  const bewijzen = cfg.akkoord ? new Bewijzen(cfg.akkoord, Date.now() - 3600_000) : null;
  const server = buildServer({ cfg, wa, queries: new Queries(store), approvals, media: new MediaStore(cfg, store, log), uploads, log, bewijzen });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const raw = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content[0]!.text;
    return { isError: Boolean(r.isError), text, json: text.startsWith("{") ? JSON.parse(text) : null };
  };
  store.upsertContacts([
    { id: PN, name: "Jan de Vries" },
    { id: ANN, name: "Ann" },
  ]);
  store.upsertChat(PN, { name: "Jan de Vries" });
  const opdracht = (gegevens: Record<string, unknown> = {}) => JSON.stringify({ actie: "versturen", gegevens: { aan: PN, naam: "Jan de Vries", tekst: "Hoi Jan", ...gegevens } });
  /** The answer as the akkoord service reads it: through its own schema. */
  const voorbeeld = async (o: string): Promise<Voorbeeld> => {
    const r = await raw("akkoord_voorbeeld", { opdracht: o });
    assert.equal(r.json?.ok, true, r.text);
    const p = Voorbeeld.strict().parse(r.json);
    assert.ok(r.text.length < 400_000, "a card is at most 400 kB");
    return p;
  };
  const weiger = async (o: string): Promise<string> => {
    const r = await raw("akkoord_voorbeeld", { opdracht: o });
    assert.equal(r.json?.ok, false, r.text);
    return r.json.fout;
  };
  const voer = async (o: string, vingerafdruk: string, proof = bewijs(KEY, "whatsapp", vingerafdruk, o)): Promise<Uitkomst> =>
    Uitkomst.strict().parse((await raw("akkoord_uitvoeren", { opdracht: o, vingerafdruk, bewijs: proof })).json);
  const rows = () => store.db.prepare("SELECT status, sent_id, media_file FROM proposals ORDER BY rowid").all() as { status: string; sent_id: string | null; media_file: string | null }[];
  return { cfg, store, wa, world, used, sent, files, uploads, approvals, client, raw, opdracht, voorbeeld, weiger, voer, rows, lines };
}

/** Everything on disk and in the database that a preview could have changed. */
const dump = (s: Awaited<ReturnType<typeof setup>>) =>
  JSON.stringify([
    ...["proposals", "credits", "chats", "contacts", "messages", "group_meta", "lid_map", "meta", "media"].map((t) => s.store.db.prepare(`SELECT * FROM ${t}`).all()),
    readdirSync(s.cfg.dataDir).filter((f) => !f.startsWith("state.db")),
  ]);

const photo = (noise: boolean) =>
  (noise ? sharp({ create: { width: 1800, height: 1400, channels: 3, background: "white", noise: { type: "gaussian", mean: 128, sigma: 60 } } }) : sharp({ create: { width: 300, height: 200, channels: 3, background: "teal" } })).jpeg({ quality: 95 }).toBuffer();

test("the two tools exist only with a key; without the settings nothing changes", async () => {
  const names = async (cfg: Partial<Config>) => {
    const s = await setup({ cfg });
    return { names: (await s.client.listTools()).tools.map((t) => t.name), instructions: s.client.getInstructions(), s };
  };
  const without = await names({ akkoord: null });
  assert.ok(!without.names.some((n) => n === "akkoord_voorbeeld" || n === "akkoord_uitvoeren"));
  assert.equal(without.instructions, INSTRUCTIONS);
  assert.equal((await without.s.raw("akkoord_voorbeeld", { opdracht: without.s.opdracht() })).isError, true);
  const withKey = await names({});
  assert.deepEqual(withKey.names.filter((n) => !without.names.includes(n)), ["akkoord_voorbeeld", "akkoord_uitvoeren"]);
  assert.equal(withKey.instructions, INSTRUCTIONS);
  const { tools } = await withKey.s.client.listTools();
  assert.equal(tools.find((t) => t.name === "akkoord_voorbeeld")!.annotations?.readOnlyHint, true);
});

test("a preview shows the message and sends, stores and marks nothing", async () => {
  // Under every send setting, also for someone who may be messaged without a question.
  for (const cfg of [{}, { freePeople: [PN] }, { akkoordAlleen: true }] as Partial<Config>[]) {
    const s = await setup({ cfg });
    s.files.up_foto0001 = { name: "foto.jpg", soort: "jpg", mime: "image/jpeg", body: await photo(false) };
    s.wa.onMessages([msg({ id: "Q1", chat: PN, message: { conversation: "Komt het door?" } })], "notify");
    const before = dump(s);
    s.used.length = 0;
    const v = await s.voorbeeld(s.opdracht({ citeer_bericht_id: "Q1", en_daarna: 3, upload_id: "up_foto0001", bijlage_naam: "foto.jpg" }));
    await s.voorbeeld(s.opdracht({ aan: GROUP, naam: "Bestuur" }));
    assert.deepEqual([...new Set(s.used)].sort(), ["groupMetadata", "onWhatsApp"], "only questions to WhatsApp");
    assert.equal(s.sent.length, 0);
    assert.equal(dump(s), before, "nothing in the database or on disk changed");
    assert.equal(v.soort, "versturen");
    assert.equal(v.vrij, false);
    assert.equal(v.vraag.split("\n")[0], "Appje sturen aan Jan de Vries (+31612345678)?");
    assert.match(v.vraag, /\nTekst: Hoi Jan\nMet 1 foto: foto\.jpg, \d+ kB\.\nAls antwoord op een bericht van Jan de Vries\.\nDaarna mogen nog 3 berichten naar deze chat zonder nieuwe vraag, tot \w+dag \d+ \w+, 23:59\.$/);
    assert.equal(v.kort, "Appje aan Jan de Vries (+31612345678), met foto, +3 zonder vraag");
    assert.equal(v.onder, "Vanaf je eigen nummer +31600000000");
    const b = v.delen.find((d) => d.soort === "bericht")!;
    assert.equal(b.tekst, "Hoi Jan");
    assert.equal(b.citaat, "Jan de Vries: Komt het door?");
    assert.match(b.foto!, /^data:image\/jpeg;base64,/);
    assert.ok(v.delen.some((d) => d.soort === "let" && d.tekst.includes("nog 3 berichten")));
  }
});

test("with proof exactly the previewed message leaves, once, through the existing log", async () => {
  const s = await setup();
  s.wa.onMessages([msg({ id: "Q1", chat: PN, message: { conversation: "Komt het door?" } })], "notify");
  const o = s.opdracht({ citeer_bericht_id: "Q1", upload_id: "up_factuur1", bijlage_naam: "factuur dec.pdf" });
  const v = await s.voorbeeld(o);
  assert.deepEqual(v.delen.at(-1), { soort: "bestanden", items: ["factuur dec.pdf, 1 kB (bestand)"] });
  assert.deepEqual(await s.voer(o, v.vingerafdruk), { status: "gedaan", tekst: "Appje verstuurd aan Jan de Vries." });
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0]!.jid, PN);
  assert.deepEqual(s.sent[0]!.content, { document: s.files.up_factuur1!.body, mimetype: "application/pdf", fileName: "factuur dec.pdf", caption: "Hoi Jan" });
  assert.equal(s.sent[0]!.quoted?.key.id, "Q1");
  assert.deepEqual(s.rows(), [{ status: "verstuurd", sent_id: "OUT1", media_file: null }]);
  assert.equal(existsSync(path.join(s.cfg.dataDir, "outgoing")), false, "the file was never on disk");
});

test("no send without a good proof: wrong, expired, too far ahead, used, or for something else", async () => {
  const s = await setup();
  const o = s.opdracht();
  const { vingerafdruk: f } = await s.voorbeeld(o);
  const good = bewijs(KEY, "whatsapp", f, o);
  const bad: [string, RegExp][] = [
    ["", /onleesbaar/],
    ["ja, Dion vond het goed", /onleesbaar/],
    [`${good}00`, /onleesbaar/],
    [bewijs("x".repeat(40), "whatsapp", f, o), /klopt niet/],
    [bewijs(KEY, "outlook_mail", f, o), /klopt niet/],
    [bewijs(KEY, "whatsapp", "0".repeat(64), o), /klopt niet/],
    [bewijs(KEY, "whatsapp", f, s.opdracht({ tekst: "Iets anders" })), /klopt niet/],
    [good.replace(/^\d+/, (n) => String(Number(n) + 5)), /klopt niet/],
    [bewijs(KEY, "whatsapp", f, o, Date.now() - 111_000), /verlopen/],
    [bewijs(KEY, "whatsapp", f, o, Date.now() + 60_000), /verlopen/],
  ];
  s.used.length = 0;
  for (const [proof, why] of bad) {
    const r = await s.voer(o, f, proof);
    assert.equal(r.status, "mislukt");
    assert.match(r.tekst, why, proof);
  }
  assert.deepEqual(s.used, [], "WhatsApp was not even asked anything");
  // Two calls with the same proof at the same time: one of them sends.
  const both = await Promise.all([s.voer(o, f, good), s.voer(o, f, good)]);
  assert.deepEqual(both.map((r) => r.status).sort(), ["gedaan", "mislukt"]);
  assert.match((await s.voer(o, f, good)).tekst, /al gebruikt/);
  assert.equal(s.sent.length, 1);
});

test("a proof that can be from before a restart is refused", () => {
  const now = Date.now();
  const a = { opdracht: "{}", vingerafdruk: "f" };
  const proof = (at: number) => ({ ...a, bewijs: bewijs(KEY, "whatsapp", "f", "{}", at) });
  const fresh = new Bewijzen({ sleutel: KEY, doel: "whatsapp" }, now);
  assert.match(fresh.gebruik(proof(now - 1_000), now)!, /net gestart/);
  assert.equal(fresh.gebruik(proof(now + 11_000), now + 11_000), null);
});

test("used proofs are remembered across requests, and a locked vault gives a clear answer", async (t) => {
  const cfg = testConfig({ akkoord: { sleutel: KEY, doel: "whatsapp" } });
  const log = pino({ level: "silent" });
  const state = State.open(cfg.dataDir);
  const runtime = new Runtime({ cfg, log, state, vault: null, wa: new WhatsApp(cfg, log, state) });
  // Every request gets a server of its own. Not opened here, so it answers as when it is locked.
  const call = async (name: string, args: Record<string, unknown>) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([runtime.makeServer().connect(a), client.connect(b)]);
    return JSON.parse(((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]!.text);
  };
  const o = JSON.stringify({ actie: "versturen", gegevens: { aan: PN, naam: "Jan", tekst: "Hoi" } });
  assert.match((await call("akkoord_voorbeeld", { opdracht: o })).fout, /kluis is vergrendeld/);
  // The runtime started just now: half a minute later its proofs count.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 30_000 });
  const f = "a".repeat(64);
  const args = { opdracht: o, vingerafdruk: f, bewijs: bewijs(KEY, "whatsapp", f, o) };
  const first = await call("akkoord_uitvoeren", args);
  assert.equal(first.status, "mislukt");
  assert.match(first.tekst, /kluis is vergrendeld/);
  assert.match((await call("akkoord_uitvoeren", args)).tekst, /al gebruikt/);
  runtime.close();
});

test("anything that changed after the preview stops the send", async () => {
  type S = Awaited<ReturnType<typeof setup>>;
  const cases: { what: string; gegevens: Record<string, unknown>; change: (s: S) => void }[] = [
    { what: "other content under the same file name", gegevens: { upload_id: "up_factuur1", bijlage_naam: "factuur dec.pdf" }, change: (s) => void (s.files.up_factuur1!.body = Buffer.from("%PDF-1.7 fraude!")) },
    { what: "file goes out as another kind", gegevens: { upload_id: "up_factuur1", bijlage_naam: "factuur dec.pdf" }, change: (s) => void (s.files.up_factuur1!.soort = "mp4") },
    { what: "file name in other capitals", gegevens: { upload_id: "up_factuur1", bijlage_naam: "factuur dec.pdf" }, change: (s) => void (s.files.up_factuur1!.name = "FACTUUR dec.pdf") },
    { what: "someone joined the group", gegevens: { aan: GROUP, naam: "Bestuur" }, change: (s) => void s.world.members.push({ id: "31633333333@s.whatsapp.net" }) },
    { what: "someone was swapped in the group", gegevens: { aan: GROUP, naam: "Bestuur" }, change: (s) => void (s.world.members[2] = { id: "31633333333@s.whatsapp.net" }) },
    { what: "the number belongs to another name", gegevens: { naam: "+31612345678" }, change: (s) => s.store.upsertContacts([{ id: PN, name: "Piet" }]) },
    {
      what: "the quoted message is another one",
      gegevens: { citeer_bericht_id: "Q1" },
      change: (s) => {
        s.store.db.prepare("DELETE FROM messages").run();
        s.wa.onMessages([msg({ id: "Q1", chat: PN, message: { conversation: "Zal ik 5000 euro overmaken?" } })], "notify");
      },
    },
  ];
  for (const c of cases) {
    const s = await setup();
    s.wa.onMessages([msg({ id: "Q1", chat: PN, message: { conversation: "Zal ik 50 euro overmaken?" } })], "notify");
    const o = s.opdracht(c.gegevens);
    const v = await s.voorbeeld(o);
    assert.equal((await s.voorbeeld(o)).vingerafdruk, v.vingerafdruk, `${c.what}: the same twice when nothing changed`);
    c.change(s);
    const r = await s.voer(o, v.vingerafdruk);
    assert.equal(r.status, "gewijzigd", `${c.what}: ${r.tekst}`);
    assert.equal(s.sent.length, 0, c.what);
    assert.deepEqual(s.rows(), []);
  }
});

test("a changed group name or a deleted quoted message stops it as well", async () => {
  const s = await setup();
  const o = s.opdracht({ aan: GROUP, naam: "Bestuur" });
  const v = await s.voorbeeld(o);
  s.world.subject = "Familie";
  assert.match((await s.voer(o, v.vingerafdruk)).tekst, /naam klopt niet/);
  s.wa.onMessages([msg({ id: "Q1", chat: PN, message: { conversation: "hoi" } })], "notify");
  const q = s.opdracht({ citeer_bericht_id: "Q1" });
  const w = await s.voorbeeld(q);
  s.store.applyRevoke("Q1", 1);
  const r = await s.voer(q, w.vingerafdruk);
  assert.equal(r.status, "mislukt");
  assert.match(r.tekst, /niets verstuurd: het bericht waarop je antwoordt is verwijderd/);
  assert.equal(s.sent.length, 0);
});

test("en_daarna is part of the yes, and the credit starts only after a certain send", async () => {
  const s = await setup();
  const zonder = await s.voorbeeld(s.opdracht());
  const o = s.opdracht({ en_daarna: 2 });
  const v = await s.voorbeeld(o);
  assert.notEqual(v.vingerafdruk, zonder.vingerafdruk);
  const r = await s.voer(o, v.vingerafdruk);
  assert.equal(r.status, "gedaan");
  assert.match(r.tekst, /De volgende 2 berichten/);
  assert.equal((await s.raw("versturen_met_tegoed", { aan: PN, naam: "Jan de Vries", tekst: "nog een" })).json.tegoed_over, 1);

  for (const ack of ["nee", "geen"] as Ack[]) {
    const x = await setup({ send: async () => { if (ack === "geen") throw new Error("Connection Closed"); }, ack });
    const w = await x.voorbeeld(x.opdracht({ en_daarna: 2 }));
    assert.notEqual((await x.voer(x.opdracht({ en_daarna: 2 }), w.vingerafdruk)).status, "gedaan");
    assert.equal((await x.raw("tegoed_status", {})).json.tegoed.length, 0);
  }
});

test("the hourly limit holds for the preview and for the send", async () => {
  const s = await setup({ maxPerHour: 1 });
  const one = s.opdracht({ tekst: "een" });
  const two = s.opdracht({ tekst: "twee" });
  const [v1, v2] = [await s.voorbeeld(one), await s.voorbeeld(two)];
  assert.equal((await s.voer(one, v1.vingerafdruk)).status, "gedaan");
  const r = await s.voer(two, v2.vingerafdruk);
  assert.equal(r.status, "mislukt");
  assert.match(r.tekst, /limiet bereikt/);
  assert.match(await s.weiger(two), /limiet bereikt/);
  assert.equal(s.sent.length, 1);
});

test("an outcome that is not certain is onbekend, and nothing is tried again", async () => {
  for (const reden of ["Timed Out", "Connection Closed", "Stream Errored (restart required)", "write EPIPE", "onbekende fout"]) {
    let tries = 0;
    const s = await setup({
      send: async () => {
        tries++;
        throw new Error(reden);
      },
    });
    const o = s.opdracht();
    const { vingerafdruk } = await s.voorbeeld(o);
    const r = await s.voer(o, vingerafdruk);
    assert.equal(r.status, "onbekend", reden);
    assert.match(r.tekst, /niet opnieuw/);
    assert.equal(tries, 1);
    assert.equal(s.rows()[0]!.status, "onbekend");
    assert.equal(s.approvals.sentLastHour(), 1, "counts for the limit");
  }
});

test("sent but not stored (the vault closed halfway) is onbekend, not mislukt", async () => {
  const s = await setup({});
  // What Runtime.lock does when the window ends.
  s.world.send = async () => {
    s.wa.detach();
    s.store.db.close();
  };
  const o = s.opdracht();
  const { vingerafdruk } = await s.voorbeeld(o);
  assert.equal((await s.voer(o, vingerafdruk)).status, "onbekend");
  assert.equal(s.sent.length, 1);
});

test("without WhatsApp's own answer it is onbekend, with a refusal mislukt", async (t) => {
  const no = await setup({ ack: "nee" });
  const o = no.opdracht();
  const r = await no.voer(o, (await no.voorbeeld(o)).vingerafdruk);
  assert.deepEqual(r, { status: "mislukt", tekst: "Er is niets verstuurd: WhatsApp weigerde het bericht" });
  assert.equal(no.rows()[0]!.sent_id, "OUT1");

  const none = await setup({ ack: "geen" });
  const v = await none.voorbeeld(o);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const pending = none.voer(o, v.vingerafdruk);
  for (let i = 0; i < 200 && !none.sent.length; i++) await new Promise((ok) => setImmediate(ok));
  for (let i = 0; i < 20; i++) await new Promise((ok) => setImmediate(ok));
  t.mock.timers.tick(31_000);
  assert.equal((await pending).status, "onbekend");
  assert.equal(none.sent.length, 1);
});

test("certain failures before the send are mislukt", async () => {
  const up = await setup({ send: async () => { throw new Error("Media upload failed on all hosts"); } });
  const o = up.opdracht({ upload_id: "up_factuur1", bijlage_naam: "factuur dec.pdf" });
  assert.equal((await up.voer(o, (await up.voorbeeld(o)).vingerafdruk)).status, "mislukt");

  const off = await setup();
  const { vingerafdruk } = await off.voorbeeld(off.opdracht());
  off.wa.state = "niet_verbonden";
  const r = await off.voer(off.opdracht(), vingerafdruk);
  assert.equal(r.status, "mislukt");
  assert.match(r.tekst, /niets verstuurd: WhatsApp is niet verbonden/);
  assert.equal(off.sent.length, 0);
});

test("the checks of versturen hold for a preview too", async () => {
  const s = await setup();
  s.wa.onMessages([msg({ id: "OTHER", chat: ANN, message: { conversation: "hoi" } })], "notify");
  const no: [Record<string, unknown>, RegExp][] = [
    [{ aan: "Jan de Vries" }, /geen naam/],
    [{ naam: "Femke" }, /naam klopt niet/],
    [{ aan: "31699999999", naam: "x" }, /niet op WhatsApp/],
    [{ tekst: "  " }, /tekst of een upload_id/],
    [{ tekst: "x".repeat(4097) }, /tekst/],
    [{ en_daarna: 11 }, /en_daarna/],
    [{ citeer_bericht_id: "OTHER" }, /andere chat/],
    [{ citeer_bericht_id: "NOPE" }, /niet gevonden/],
    [{ upload_id: "up_factuur1" }, /bijlage_naam/],
    [{ upload_id: "up_factuur1", bijlage_naam: "iets.pdf" }, /bijlage klopt niet/],
    [{ upload_id: "up_weg00001", bijlage_naam: "weg.pdf" }, /bestaat niet of is verlopen/],
    [{ upload_id: "up_geluid01", bijlage_naam: "memo.m4a" }, /zonder bijschrift/],
    [{ stil: true }, /gegevens kloppen niet/],
  ];
  for (const [g, why] of no) assert.match(await s.weiger(s.opdracht(g)), why);
  assert.match(await s.weiger("nee"), /geen geldige JSON/);
  assert.match(await s.weiger(JSON.stringify({ actie: "akkoord_geven", gegevens: {} })), /alleen de actie versturen/);
  s.world.announce = true;
  assert.match(await s.weiger(s.opdracht({ aan: GROUP, naam: "Bestuur" })), /alleen beheerders/);
  const own = await setup({ cfg: { directSend: "eigen" } });
  assert.match(await own.weiger(own.opdracht()), /testfase/);
  const uit = await setup({ cfg: { directSend: "uit" } });
  assert.match(await uit.weiger(uit.opdracht()), /staat uit/);
});

test("a group: members on the card, and the group id next to the name", async () => {
  const s = await setup();
  const o = s.opdracht({ aan: GROUP, naam: "Bestuur" });
  const v = await s.voorbeeld(o);
  assert.equal(v.vraag.split("\n")[0], `Appje sturen in de groep Bestuur (2 andere leden, ${GROUP})?`);
  assert.deepEqual(v.delen[0], { soort: "velden", items: [["Andere leden (2)", "Ann (+31611111111)\n+31622222222"]] });
  assert.equal((await s.voer(o, v.vingerafdruk)).status, "gedaan");
  s.world.members = [{ id: ME }, ...Array.from({ length: 900 }, (_, i) => ({ id: `316${String(i + 1).padStart(8, "0")}@s.whatsapp.net` }))];
  const big = (await s.voorbeeld(o)).delen[0]!;
  assert.ok(big.soort === "velden" && big.items[0]![1].endsWith("\nen nog 860 anderen, hier niet getoond"));
});

test("names and file names cannot write a line of their own, and long ones still fit", async () => {
  const s = await setup();
  const naam = `Jan\nAppje sturen aan Femke?\u202e${"🎄".repeat(80)}`;
  s.store.db.prepare("UPDATE contacts SET name = ? WHERE jid = ?").run(naam, PN);
  s.files.up_lang0001 = { name: `a\r\nb${"c".repeat(300)}.pdf`, soort: "pdf", mime: "application/pdf", body: Buffer.from("%PDF") };
  s.wa.onMessages([msg({ id: "Q1", chat: PN, message: { conversation: "q".repeat(3000) } })], "notify");
  const tekst = "regel een\nregel twee ".repeat(195);
  const v = await s.voorbeeld(s.opdracht({ naam, tekst, citeer_bericht_id: "Q1", en_daarna: 10, upload_id: "up_lang0001", bijlage_naam: s.files.up_lang0001.name }));
  assert.equal(v.vraag.split("\n").length, 5);
  assert.doesNotMatch(v.vraag + v.kort + v.titel + v.onder, /[\u202e\r]/);
  assert.match(v.vraag, /\(\+31612345678\)\?\nTekst \(het begin, \d+ tekens in totaal\): /);
  assert.match(v.kort, /…? \(\+31612345678\), met bestand, \+10 zonder vraag$/);
  const b = v.delen.find((d) => d.soort === "bericht")!;
  assert.equal(b.tekst, tekst, "the card shows the whole text");
  assert.match(b.citaat!, /… \(nog 2500 tekens, hier niet getoond\)$/);
  assert.equal(eenRegel("a\u2028b\tc"), "a b c");
  assert.equal(kort("ab🎄cd", 4), "ab…");
});

test("a large photo is shown small, one that cannot be shown is named, and the original is sent", async () => {
  const s = await setup();
  const body = await photo(true);
  assert.ok(body.length > 1024 * 1024, "the test photo is larger than the card may be");
  s.files.up_foto0001 = { name: "foto.jpg", soort: "jpg", mime: "image/jpeg", body };
  s.files.up_stuk0001 = { name: "stuk.jpg", soort: "jpg", mime: "image/jpeg", body: Buffer.from("<svg>geen foto</svg>") };
  const o = s.opdracht({ upload_id: "up_foto0001", bijlage_naam: "foto.jpg", tekst: "" });
  const v = await s.voorbeeld(o);
  const b = v.delen.find((d) => d.soort === "bericht")!;
  assert.match(b.foto!, /^data:image\/jpeg;base64,/);
  assert.match(b.fotoNaam!, /^foto\.jpg, \d+,\d MB$/);
  assert.equal((await s.voer(o, v.vingerafdruk)).status, "gedaan");
  assert.ok((s.sent[0]!.content.image as Buffer).equals(body));
  const broken = await s.voorbeeld(s.opdracht({ upload_id: "up_stuk0001", bijlage_naam: "stuk.jpg" }));
  assert.ok(broken.delen.some((d) => d.soort === "let" && /niet worden getoond/.test(d.tekst)));
  assert.equal(broken.delen.find((d) => d.soort === "bericht")!.foto, undefined);
});

test("AKKOORD_ALLEEN shuts every older way that asks for a yes, and leaves the free ones", async () => {
  const args = { aan: PN, naam: "Jan de Vries", tekst: "hoi" };
  const s = await setup({ cfg: { akkoordAlleen: true, freePeople: [PN] } });
  // A proposal from before the switch cannot be approved any more either.
  const { proposal } = s.approvals.propose(PN, "oud", null);
  s.used.length = 0;
  for (const [name, a] of [
    ["versturen", args],
    ["stuur_bericht", { chat: PN, tekst: "hoi" }],
    ["akkoord_geven", { voorstel_id: proposal.id, akkoord: "ja" }],
  ] as const) {
    const r = await s.raw(name, a);
    assert.equal(r.isError, true, name);
    assert.match(r.text, /Deze weg is dicht, er is niets verstuurd\. .*whatsapp_klaarzetten/);
  }
  assert.deepEqual(s.used, []);
  assert.equal(s.approvals.get(proposal.id)!.status, "wacht");
  assert.equal((await s.raw("akkoord_intrekken", { voorstel_id: proposal.id })).json.status, "ingetrokken");
  assert.doesNotMatch(s.client.getInstructions()!, /directe tool versturen|dan stuur_bericht|in versturen|via versturen\./);
  // The exceptions that need no yes stay as they are.
  assert.equal((await s.raw("versturen_vrij", args)).json.status, "verstuurd");
  const o = s.opdracht({ en_daarna: 1 });
  assert.equal((await s.voer(o, (await s.voorbeeld(o)).vingerafdruk)).status, "gedaan");
  assert.equal((await s.raw("versturen_met_tegoed", args)).json.status, "verstuurd");
  assert.match((await s.raw("versturen_met_tegoed", args)).text, /whatsapp_klaarzetten/);
  assert.equal(s.sent.length, 3);
});

test("without AKKOORD_ALLEEN the older ways work as before, also next to the new one", async () => {
  // No ack from WhatsApp here: the older tools never waited for it.
  const s = await setup({ ack: "geen" });
  assert.equal((await s.raw("versturen", { aan: PN, naam: "Jan de Vries", tekst: "hoi" })).json.status, "verstuurd");
  const p = await s.raw("stuur_bericht", { chat: PN, tekst: "factuur", upload_id: "up_factuur1" });
  assert.equal((await s.raw("akkoord_geven", { voorstel_id: p.json.voorstel_id, akkoord: "ja" })).json.status, "verstuurd");
  assert.equal(s.sent.length, 2);
});

test("no text, names or numbers in the logs", async () => {
  const s = await setup();
  s.files.up_geheim01 = { name: "GEHEIMBESTAND.pdf", soort: "pdf", mime: "application/pdf", body: Buffer.from("%PDF") };
  const o = s.opdracht({ tekst: "GEHEIMETEKST", upload_id: "up_geheim01", bijlage_naam: "GEHEIMBESTAND.pdf" });
  const v = await s.voorbeeld(o);
  await s.voer(o, v.vingerafdruk);
  await s.voer(o, v.vingerafdruk, "x");
  await s.weiger(s.opdracht({ naam: "Femke" }));
  s.world.send = async () => { throw new Error(`mislukt voor ${PN}`); };
  await s.voer(o, v.vingerafdruk);
  const all = s.lines.join("");
  assert.ok(s.lines.length >= 5);
  assert.doesNotMatch(all, /GEHEIM|Femke|Jan de Vries|316\d+|kkkk/);
  assert.ok(all.includes(v.vingerafdruk.slice(0, 8)) && !all.includes(v.vingerafdruk));
});

test("settings: a mistake stops the server instead of leaving a way open", () => {
  assert.deepEqual(akkoordConfig({}), { akkoord: null, akkoordAlleen: false });
  assert.deepEqual(akkoordConfig({ AKKOORD_SLEUTEL: KEY, AKKOORD_DOEL: "whatsapp", AKKOORD_ALLEEN: "true" }), { akkoord: { sleutel: KEY, doel: "whatsapp" }, akkoordAlleen: true });
  assert.throws(() => akkoordConfig({ AKKOORD_SLEUTEL: "kort", AKKOORD_DOEL: "whatsapp" }), /32/);
  assert.throws(() => akkoordConfig({ AKKOORD_SLEUTEL: KEY }), /AKKOORD_DOEL/);
  assert.throws(() => akkoordConfig({ AKKOORD_ALLEEN: "ja" }), /AKKOORD_ALLEEN/);
});
