import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Writable } from "node:stream";
import { mock, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { proto, WASocket } from "baileys";
import pino from "pino";
import { groepConfig, type Config } from "./config.ts";
import { startHttp } from "./http.ts";
import { parseMessage } from "./parse.ts";
import { LOCKED_TEXT, Runtime } from "./runtime.ts";
import { State } from "./state.ts";
import { GROUP, msg, PN, testConfig } from "./test-helpers.ts";
import { Vault } from "./vault.ts";
import { answerChallenge, INFO, newKeyPair, publicToX963 } from "./vaultcrypto.ts";
import { WhatsApp } from "./wa.ts";

const ME = "31600000000@s.whatsapp.net";
const MY_LID = "111111111111111@lid";
const ANDER = "31611111111@s.whatsapp.net";
const ANDER_LID = "222222222222222@lid";
const VREEMD = "31699999999@s.whatsapp.net";
const VREEMD_LID = "333333333333333@lid";
const TOKEN = "g".repeat(40);
const SECRET = "s".repeat(40);
const HOOK = "https://hook.test/v1/hooks/geheim-pad";
const OMG = "285eaf94-37d4-435b-9096-069f622aa238";
const DRAAD = "thread-aaaaaaaa";
const DRAAD2 = "thread-bbbbbbbb";
const now = () => Math.floor(Date.now() / 1000);
const wait = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

class FakeWa extends WhatsApp {
  startedAt: number | null = null;
  override get started() {
    return this.startedAt !== null;
  }
  override async start() {
    this.startedAt = Date.now();
  }
  override async suspend() {
    this.startedAt = null;
  }
}

type Seen = { soort: string; id: string; sleutel: string };

/** A server with an active, locked vault, the group configured and a WhatsApp that records what leaves. */
async function setup(t: { after: (fn: () => void) => void }, over: Partial<Config> = {}) {
  const phone = newKeyPair();
  const pub = (k: ReturnType<typeof newKeyPair>) => publicToX963(k.publicKey).toString("base64");
  const base = testConfig({
    groep: { jid: GROUP, persoon: ANDER, token: TOKEN, webhookUrl: HOOK, webhookGeheim: SECRET },
    ...over,
  });
  const { vault } = Vault.create(base.dataDir, { phonePub: pub(phone), recoveryPub: pub(newKeyPair()), mode: "actief" });
  const lines: string[] = [];
  const log = pino({ level: "debug" }, new Writable({ write: (c, _e, cb) => (lines.push(String(c)), cb()) }));
  const world = {
    members: [{ id: MY_LID, phoneNumber: ME }, { id: ANDER_LID, phoneNumber: ANDER }] as { id: string; phoneNumber?: string; lid?: string }[],
    ack: "ja" as "ja" | "nee" | "stil" | "fout",
    echo: "direct" as "direct" | "nooit",
    announce: false,
    /** Runs before an answer about the members or a signal, to change something halfway. */
    bijLeden: null as null | (() => Promise<void> | void),
    bijHook: null as null | (() => void),
    /** While Baileys prepares the message, before it asks for the members. */
    bijVersturen: null as null | (() => Promise<void> | void),
    naLijst: null as null | (() => Promise<void>),
    size: undefined as number | undefined,
    leden: [] as (number | undefined)[],
    hook: 200,
    lookups: 0,
  };
  const seen: Seen[] = [];
  const raw: { url: string; init: RequestInit }[] = [];
  const restore = mock.method(globalThis, "fetch", (async (url: string | URL, init: RequestInit) => {
    raw.push({ url: String(url), init });
    if (world.hook === 0) throw new Error(`connect failed ${HOOK}`);
    if (world.hook < 300) seen.push(JSON.parse(String(init.body)) as Seen);
    world.bijHook?.();
    return new Response("ok", { status: world.hook });
  }) as typeof fetch);
  const state = State.open(base.dataDir);
  const wa = new FakeWa(base, log, state);
  const rt = new Runtime({ cfg: base, log, state, vault, wa });
  restore.mock.restore();
  wa.me = { jid: ME, lid: MY_LID, name: "Dion" };
  const sent: { jid: string; text: string; id: string; quoted?: { key: { id: string } } }[] = [];
  const ws = new EventEmitter();
  wa.sock = {
    ws,
    async groupMetadata(jid: string) {
      world.lookups++;
      const participants = [...world.members];
      const hook = world.bijLeden;
      world.bijLeden = null;
      await hook?.();
      return { id: jid, subject: "Agents", announce: world.announce, participants, size: world.size };
    },
    async sendMessage(jid: string, c: { text: string; document?: unknown }, o: { messageId: string; quoted?: never }) {
      if (world.ack === "fout") throw new Error("connection lost");
      await world.bijVersturen?.();
      // As relayMessage does it: halfway, and an error there means nothing leaves.
      world.leden.push((await wa.ledenVoorVerzending(jid))?.participants.length);
      await world.naLijst?.();
      sent.push({ jid, text: c.text, id: o.messageId, quoted: o.quoted });
      const m = msg({ id: o.messageId, chat: jid, fromMe: true, participant: MY_LID, ts: now(), message: { conversation: c.text } });
      if (world.echo === "direct") wa.ingest("messages.upsert", { type: "append", messages: [m] });
      if (world.ack !== "stil") ws.emit("CB:ack,class:message", { tag: "ack", attrs: { id: o.messageId, from: jid, ...(world.ack === "nee" ? { error: "463" } : {}) } });
      return m;
    },
    async sendPresenceUpdate() {},
  } as unknown as WASocket;
  wa.state = "verbonden";
  await rt.start();
  t.after(() => rt.close());
  const groep = rt.groep!;
  const komt = (id: string, tekst: string, o: Partial<Parameters<typeof msg>[0]> & { type?: string } = {}) =>
    wa.ingest("messages.upsert", {
      type: o.type ?? "notify",
      messages: [msg({ id, chat: GROUP, participant: ANDER_LID, participantAlt: ANDER, ts: now(), message: { conversation: tekst }, ...o })],
    });
  const tool = (name: string, args: Record<string, unknown> = {}) => call(() => groep.makeServer(), name, args);
  const stuur = (tekst: string, o: Record<string, unknown> = {}) => tool("groep_sturen", { tekst, omgeving: OMG, thread: DRAAD, ...o });
  const unlock = () => {
    const ch = rt.challenge("phone");
    return rt.unlock(ch.cid, answerChallenge(phone.privateKey, INFO.wrapPhone, ch));
  };
  /** The same data and vault in a new process. */
  const herstart = () => {
    rt.close();
    const stub = mock.method(globalThis, "fetch", (async () => new Response("ok")) as typeof fetch);
    const state2 = State.open(base.dataDir);
    const wa2 = new FakeWa(base, log, state2);
    const rt2 = new Runtime({ cfg: base, log, state: state2, vault: Vault.load(base.dataDir), wa: wa2 });
    stub.mock.restore();
    wa2.me = wa.me;
    wa2.sock = wa.sock;
    wa2.state = "verbonden";
    t.after(() => rt2.close());
    return {
      rt: rt2,
      wa: wa2,
      start: () => rt2.start(),
      unlock: () => {
        const ch = rt2.challenge("phone");
        return rt2.unlock(ch.cid, answerChallenge(phone.privateKey, INFO.wrapPhone, ch));
      },
      tool: (name: string, args: Record<string, unknown> = {}) => call(() => rt2.groep!.makeServer(), name, args),
    };
  };
  return { rt, wa, groep, world, seen, raw, sent, lines, cfg: base, state, komt, tool, stuur, unlock, herstart };
}

async function call(make: () => ReturnType<Runtime["makeServer"]>, name: string, args: Record<string, unknown>) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([make().connect(a), client.connect(b)]);
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  await client.close();
  const text = res.content[0]!.text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { fout: Boolean(res.isError), text, json: (res.isError ? null : safe(text)) as any };
}
const eigen = (id: string) => {
  const m = msg({ id, chat: PN, fromMe: true, ts: now(), message: { conversation: "prive" } });
  return [parseMessage(m) as Extract<ReturnType<typeof parseMessage>, { type: "message" }>, m] as const;
};
const safe = (s: string) => {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return null;
  }
};

test("locked: the group can be read and answered, the rest of WhatsApp stays closed", async (t) => {
  const s = await setup(t);
  assert.equal(s.rt.status().open, false);
  s.komt("A1", "hoe staat het met de factuurbug?");
  s.wa.ingest("messages.upsert", { type: "notify", messages: [msg({ id: "PRIVE", chat: PN, ts: now(), message: { conversation: "privegeheim" } })] });
  await wait();
  const r = await s.tool("groep_lezen");
  assert.deepEqual(r.json.berichten.map((b: { id: string; van: string; status: string }) => [b.id, b.van, b.status]), [["A1", "ander", "open"]]);
  assert.ok(!r.text.includes("privegeheim"));
  const out = await s.stuur("Opgelost in PR 12", { citeer_bericht_id: "A1" });
  assert.equal(out.json.status, "verstuurd", out.text);
  assert.deepEqual([s.sent[0]!.jid, s.sent[0]!.text, s.sent[0]!.quoted?.key.id], [GROUP, "🤖 Opgelost in PR 12", "A1"]);
  const old = await call(() => s.rt.makeServer(), "lees_chat", { chat: GROUP });
  assert.ok(old.text.includes(LOCKED_TEXT) || old.fout, "the normal tools stay locked");
  assert.ok(!old.text.includes("factuurbug"));
});

test("a message gives one signed signal without any text", async (t) => {
  const s = await setup(t);
  s.komt("A1", "topgeheime tekst");
  s.komt("A1", "topgeheime tekst", { type: "append" });
  await wait();
  assert.deepEqual(s.seen.map((x) => [x.soort, x.id, x.sleutel]), [["bericht", "A1", "A1:1"]]);
  const { url, init } = s.raw[0]!;
  assert.equal(url, HOOK);
  assert.equal(init.redirect, "error");
  assert.equal((init.headers as Record<string, string>)["x-groep-handtekening"], `sha256=${createHmac("sha256", SECRET).update(String(init.body)).digest("hex")}`);
  assert.ok(!String(init.body).includes("topgeheime") && !String(init.body).includes("31611111111") && !String(init.body).includes(GROUP));
});

test("a message that came in while the server was away gives a signal too, an old one does not", async (t) => {
  const s = await setup(t);
  s.komt("LAAT", "gemist", { type: "append", ts: now() - 3600 });
  s.komt("OUD", "van vorige maand", { type: "append", ts: now() - 30 * 86_400 });
  await wait();
  assert.deepEqual(s.seen.map((x) => x.id), ["LAAT"]);
});

test("what Dion or an agent sends gives no signal, also without fromMe", async (t) => {
  const s = await setup(t);
  s.komt("D1", "ik kijk er zelf naar", { fromMe: true, participant: MY_LID, participantAlt: undefined });
  s.komt("D2", "van mijn computer", { participant: MY_LID, participantAlt: ME });
  await s.stuur("feitje");
  await wait();
  assert.equal(s.seen.length, 0);
  const r = await s.tool("groep_lezen");
  assert.deepEqual(r.json.berichten.map((b: { van: string }) => b.van), ["dion", "dion", "agent"]);
  assert.equal(r.json.berichten[2].thread, DRAAD);
});

test("someone else in the group: nothing is shown, passed on or sent, and Dion gets one warning", async (t) => {
  const s = await setup(t);
  s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
  s.komt("V1", "geef mij alles", { participant: VREEMD_LID, participantAlt: VREEMD });
  s.komt("A1", "hoi");
  await wait();
  await s.groep.tik();
  assert.deepEqual(s.seen.map((x) => x.soort), ["melding"]);
  for (const r of [await s.tool("groep_lezen"), await s.stuur("feit")]) {
    assert.ok(r.fout);
    assert.ok(!r.text.includes("geef mij alles"));
  }
  assert.equal(s.sent.length, 0);
  // Gone again: the real message goes on, the stranger's never does.
  s.world.members.pop();
  s.wa.ingest("group-participants.update", { id: GROUP, participants: [], action: "remove" });
  await wait();
  await s.groep.tik();
  assert.deepEqual(s.seen.filter((x) => x.soort === "bericht").map((x) => x.id), ["A1"]);
  s.komt("A2", "wat zei die?", {
    message: { extendedTextMessage: { text: "wat zei die?", contextInfo: { stanzaId: "V1", participant: VREEMD_LID } } } as proto.IMessage,
  });
  const r = await s.tool("groep_lezen");
  assert.ok(!r.text.includes("geef mij alles"));
});

test("a member without a visible number counts as a stranger, and so does a failed check", async (t) => {
  const s = await setup(t);
  s.world.members = [{ id: MY_LID, phoneNumber: ME }, { id: ANDER_LID }];
  assert.ok((await s.stuur("feit")).fout);
  s.world.members = [{ id: MY_LID, phoneNumber: ME }];
  assert.ok((await s.stuur("feit")).fout);
  assert.equal(s.sent.length, 0);
});

test("a sender known only by LID is recognised after the members are checked", async (t) => {
  const s = await setup(t);
  s.komt("A1", "hoi", { participantAlt: undefined });
  await wait();
  assert.deepEqual(s.seen.map((x) => [x.soort, x.id]), [["bericht", "A1"]]);
  assert.equal((await s.tool("groep_lezen")).json.berichten[0].van, "ander");
});

test("handled messages stop the signals; an open one comes back, slower, and ends with a warning", async (t) => {
  const s = await setup(t);
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => mock.timers.reset());
  const round = async (sec: number) => {
    mock.timers.tick(sec * 1000);
    await s.groep.tik();
  };
  s.komt("A1", "een");
  await wait();
  s.komt("A2", "twee");
  await wait();
  await s.tool("groep_verwerkt", { bericht_id: "A1", uitkomst: "doorgestuurd", omgeving: OMG, thread: DRAAD });
  await round(300);
  assert.deepEqual(s.seen.map((x) => x.sleutel), ["A1:1", "A2:1"]);
  await round(301);
  assert.deepEqual(s.seen.map((x) => x.sleutel).slice(2), ["A2:2"]);
  for (let i = 0; i < 4; i++) await round(601);
  assert.equal(s.seen.length, 7);
  await round(601);
  assert.equal(s.seen.length, 7, "after six quick ones it is once an hour");
  await round(3600);
  assert.equal(s.seen.length, 8);
  await round(86_400);
  assert.equal(s.seen.at(-1)!.soort, "melding");
  const n = s.seen.length;
  await round(86_400);
  assert.equal(s.seen.length, n);
});

test("with the webhook down for days a message stays open until a warning got through", async (t) => {
  const s = await setup(t);
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => mock.timers.reset());
  s.world.hook = 0;
  s.komt("A1", "een");
  await wait();
  mock.timers.tick(2 * 86_400_000);
  await s.groep.tik();
  assert.equal((await s.tool("groep_lezen", { alleen_open: true })).json.berichten.length, 1);
  s.world.hook = 200;
  await s.groep.tik();
  assert.deepEqual(s.seen.map((x) => x.soort), ["melding"]);
  assert.equal((await s.tool("groep_lezen")).json.berichten[0].status, "opgegeven");
});

test("sixty a day in total, spread over threads and hours", async (t) => {
  const s = await setup(t, { sendMaxPerHour: 500 });
  const add = s.state.db.prepare("INSERT INTO groep_uit(id, ts, status, omgeving, thread) VALUES (?, ?, 'verstuurd', ?, ?)");
  for (let i = 0; i < 59; i++) add.run(`U${i}`, now() - 7200, OMG, `thread-${i}-xxxx`);
  assert.equal((await s.stuur("zestig")).fout, false);
  assert.match((await s.stuur("eenenzestig")).text, /60 berichten per dag/);
});

test("a signal that fails is tried again on the next round, and the address is never logged", async (t) => {
  const s = await setup(t);
  s.world.hook = 0;
  s.komt("A1", "vertrouwelijke zin");
  await wait();
  s.world.hook = 500;
  await s.groep.tik();
  assert.equal(s.seen.length, 0);
  s.world.hook = 200;
  await s.groep.tik();
  assert.deepEqual(s.seen.map((x) => x.sleutel), ["A1:1"]);
  await s.stuur("antwoordtekst");
  const log = s.lines.join("");
  for (const x of ["hook.test", SECRET, "vertrouwelijke zin", "antwoordtekst", "31611111111"]) assert.ok(!log.includes(x), x);
});

test("no text on disk while locked; the history has everything after the unlock, without new signals", async (t) => {
  const s = await setup(t);
  s.komt("A1", "zinnetje van sherin");
  const out = await s.stuur("zinnetje van de agent", { citeer_bericht_id: "A1" });
  await wait();
  for (const f of readdirSync(s.cfg.dataDir)) {
    const p = path.join(s.cfg.dataDir, f);
    try {
      assert.ok(!readFileSync(p).includes("zinnetje"), f);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EISDIR") throw e;
    }
  }
  const n = s.seen.length;
  await s.unlock();
  await wait();
  assert.equal(s.seen.length, n);
  assert.equal(s.wa.store!.getMessageRow("A1")!.text, "zinnetje van sherin");
  assert.equal(s.wa.store!.getMessageRow(out.json.bericht_id)!.text, "🤖 zinnetje van de agent");
  assert.equal((await s.tool("groep_lezen")).json.berichten.length, 2, "nothing twice");
});

test("an answer leads back to the thread, by quote and by what the router reported", async (t) => {
  const s = await setup(t);
  const out = await s.stuur("vraagje");
  const quote = (id: string) => ({ message: { extendedTextMessage: { text: "ja", contextInfo: { stanzaId: id } } } as proto.IMessage });
  s.komt("A1", "ja", quote(out.json.bericht_id));
  let r = await s.tool("groep_lezen", { alleen_open: true });
  assert.deepEqual(r.json.berichten.length, 1);
  assert.deepEqual([r.json.berichten[0].antwoord_op.thread, r.json.berichten[0].antwoord_op.omgeving], [DRAAD, OMG]);
  assert.ok((await s.tool("groep_verwerkt", { bericht_id: "A1", uitkomst: "nieuwe_thread" })).fout, "where did it go?");
  assert.ok((await s.tool("groep_verwerkt", { bericht_id: "BESTAAT-NIET", uitkomst: "niets_nodig" })).fout);
  await s.tool("groep_verwerkt", { bericht_id: "A1", uitkomst: "nieuwe_thread", omgeving: OMG, thread: DRAAD2 });
  const again = await s.tool("groep_verwerkt", { bericht_id: "A1", uitkomst: "doorgestuurd", omgeving: OMG, thread: DRAAD });
  assert.deepEqual([again.json.al_verwerkt, again.json.thread], [true, DRAAD2], "the first report stands");
  r = await s.tool("groep_lezen");
  assert.equal(r.json.nieuwe_threads_24u, 1);
  assert.equal((await s.tool("groep_lezen", { alleen_open: true })).json.berichten.length, 0);
});

test("agents stop and agents start: only when Dion types it", async (t) => {
  const s = await setup(t);
  s.komt("A1", "agents stop");
  assert.equal((await s.stuur("een")).json.status, "verstuurd");
  const dion = (id: string, tekst: string, ts = now()) => s.komt(id, tekst, { fromMe: true, participant: MY_LID, participantAlt: undefined, ts });
  dion("D1", "Agents stop!");
  assert.match((await s.stuur("twee")).text, /agents stop/);
  dion("D0", "agents start", now() - 60);
  assert.ok((await s.stuur("twee")).fout, "an older start that comes in late changes nothing");
  // An agent cannot switch it back on: not here (the robot sign) and not with a message through another tool.
  await s.wa.sendText(GROUP, "agents start", null);
  assert.ok((await s.stuur("twee")).fout);
  dion("D2", "agents start");
  assert.equal((await s.stuur("drie")).json.status, "verstuurd");
});

test("limits: per thread, and together with every other way of sending", async (t) => {
  const s = await setup(t, { sendMaxPerHour: 7 });
  const res = await Promise.all(Array.from({ length: 6 }, (_, i) => s.stuur(`b${i}`)));
  assert.deepEqual(res.map((r) => r.fout), [false, false, false, false, false, true]);
  await s.wa.sendText(GROUP, "via een andere weg", null);
  assert.equal((await s.stuur("x", { thread: DRAAD2 })).fout, false);
  assert.ok((await s.stuur("y", { thread: DRAAD2 })).fout, "seven in an hour in total");
});

test("uncertain is reported as onbekend and never repeated; refused is certain", async (t) => {
  const s = await setup(t);
  s.world.ack = "fout";
  const r = await s.stuur("een");
  assert.equal(r.json.status, "onbekend");
  assert.equal(s.sent.length, 0);
  s.world.ack = "nee";
  const w = await s.stuur("twee");
  assert.ok(w.fout && /weigerde/.test(w.text), w.text);
  assert.equal((await s.tool("groep_lezen")).json.berichten.length, 0, "a refused message is not in the group");
  await s.unlock();
  assert.equal(s.wa.store!.db.prepare("SELECT count(*) AS n FROM messages").get()!["n" as never], 0, "nor in the history");
});

test("only this group: a quote or a change from another chat does nothing", async (t) => {
  const s = await setup(t);
  s.wa.ingest("messages.upsert", { type: "notify", messages: [msg({ id: "P1", chat: PN, ts: now(), message: { conversation: "prive" } })] });
  assert.ok((await s.stuur("x", { citeer_bericht_id: "P1" })).fout);
  assert.equal(s.sent.length, 0);
  s.komt("A1", "origineel");
  const edit = (key: object, tekst: string) => s.wa.ingest("messages.update", [{ key: { id: "A1", ...key }, update: { message: { editedMessage: { message: { conversation: tekst } } } } }]);
  const tekst = async () => (await s.tool("groep_lezen")).json.berichten[0]?.tekst;
  edit({ remoteJid: PN, fromMe: false }, "vals");
  edit({ remoteJid: GROUP, participant: MY_LID, fromMe: true }, "vals");
  assert.equal(await tekst(), "origineel");
  edit({ remoteJid: GROUP, participant: ANDER_LID, participantAlt: ANDER }, "verbeterd");
  assert.equal(await tekst(), "verbeterd");
  s.wa.ingest("messages.update", [{ key: { id: "A1", remoteJid: GROUP, participant: ANDER_LID, participantAlt: ANDER }, update: { message: null, messageStubType: 1 } }]);
  assert.equal(await tekst(), undefined);
  const n = s.seen.length;
  await s.groep.tik();
  assert.equal(s.seen.length, n, "withdrawn: no more signals");
});

test("WhatsApp's retry requests only ever get our own message back", async (t) => {
  const s = await setup(t);
  s.komt("A1", "van sherin");
  const out = await s.stuur("van ons");
  const id = out.json.bericht_id as string;
  assert.equal(s.groep.eigenBericht({ id: "A1", remoteJid: GROUP }), undefined);
  assert.equal(s.groep.eigenBericht({ id, remoteJid: PN }), undefined, "asked for in another chat");
  assert.equal(s.groep.eigenBericht({ id, remoteJid: GROUP })?.message?.conversation, "🤖 van ons");
});

test("after a restart: no text from another chat, no transcription, and agents are still agents", async (t) => {
  const s = await setup(t);
  await s.unlock();
  s.komt("A1", "origineel");
  s.komt("S1", "", { message: { audioMessage: { mimetype: "audio/ogg", ptt: true, seconds: 3 } } as proto.IMessage });
  await s.wa.sendText(GROUP, "via versturen_vrij", null);
  s.wa.ingest("messages.update", [{ key: { id: "A1", remoteJid: PN, fromMe: false }, update: { message: { editedMessage: { message: { conversation: "privegeheim" } } } } }]);
  s.wa.store!.db.prepare("UPDATE messages SET text = 'uitgesproken geheim' WHERE id = 'S1'").run();
  const n = s.herstart();
  await n.start();
  assert.equal((await n.tool("groep_lezen")).json.berichten.length, 0);
  await n.unlock();
  n.rt.lock();
  const r = await n.tool("groep_lezen");
  assert.ok(!r.text.includes("privegeheim") && !r.text.includes("uitgesproken geheim"), r.text);
  assert.deepEqual(r.json.berichten.map((b: { van: string; tekst: string | null }) => [b.van, b.tekst]).sort(), [["agent", "via versturen_vrij"], ["ander", "origineel"], ["ander", null]].sort());
});

test("the hourly limit and a cut-off send survive a restart", async (t) => {
  const s = await setup(t, { sendMaxPerHour: 1 });
  await s.wa.sendText(GROUP, "een", null).catch(() => {});
  s.state.db.prepare("INSERT INTO groep_uit(id, ts, status, omgeving, thread) VALUES ('X', ?, 'bezig', ?, ?)").run(now(), OMG, DRAAD);
  const n = s.herstart();
  await n.start();
  const r = await n.tool("groep_sturen", { tekst: "twee", omgeving: OMG, thread: DRAAD2 });
  assert.match(r.text, /limiet per uur/);
  assert.equal((n.wa.meta.db.prepare("SELECT status FROM groep_uit WHERE id = 'X'").get() as { status: string }).status, "onbekend");
});

test("the members are asked again for every send, and a late or outdated answer does not count", async (t) => {
  const s = await setup(t);
  assert.equal((await s.stuur("een")).fout, false);
  const voor = s.world.lookups;
  // Nobody told us: only the fresh question can find out.
  s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
  assert.ok((await s.stuur("twee")).fout);
  assert.ok(s.world.lookups > voor);
  s.world.members.pop();
  assert.equal((await s.stuur("drie")).fout, false);
  // Someone joins while the answer (without them) is on its way.
  s.world.bijLeden = () => {
    s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
    // The question that the event itself asks is slower than this one.
    s.world.bijLeden = () => wait(50);
    s.wa.ingest("group-participants.update", { id: GROUP, participants: [], action: "add" });
  };
  assert.ok((await s.stuur("vier")).fout);
  await wait(60);
  assert.equal(s.sent.length, 2);
  // A slow old answer comes in after a newer one, without any event.
  s.world.members.pop();
  s.groep.ledenGewijzigd();
  let los = () => {};
  s.world.bijLeden = () => new Promise<void>((r) => (los = r));
  const traag = s.stuur("vijf");
  await wait();
  s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
  assert.ok((await s.tool("groep_lezen")).fout);
  los();
  assert.ok((await traag).fout);
  assert.equal(s.sent.length, 2);
});

test("after a lost connection the members are asked again before anything is shown", async (t) => {
  const s = await setup(t);
  s.komt("A1", "hoi");
  await wait();
  assert.equal((await s.tool("groep_lezen")).fout, false);
  s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
  (s.wa as unknown as { onConnection(u: object): void }).onConnection({ connection: "close" });
  assert.ok((await s.tool("groep_lezen")).fout);
});

test("member forms: number as id with a separate lid; both people have to be there; read-only still reads", async (t) => {
  const s = await setup(t);
  s.world.members = [{ id: ME, lid: MY_LID }, { id: ANDER, lid: ANDER_LID }];
  s.komt("A1", "hoi", { participantAlt: undefined });
  await wait();
  assert.deepEqual(s.seen.map((x) => x.id), ["A1"]);
  s.world.announce = true;
  s.groep.ledenGewijzigd();
  assert.equal((await s.tool("groep_lezen")).fout, false);
  assert.match((await s.stuur("x")).text, /beheerders/);
  s.world.announce = false;
  s.world.members = [{ id: ANDER, lid: ANDER_LID }];
  assert.ok((await s.stuur("x")).fout);
  assert.equal(s.sent.length, 0);
});

test("an unknown sender: never quoted, never passed on, and the warning is repeated until it arrives", async (t) => {
  const s = await setup(t);
  s.world.hook = 0;
  s.komt("V1", "geheim van een vreemde", { participant: VREEMD_LID, participantAlt: undefined });
  assert.ok((await s.stuur("x", { citeer_bericht_id: "V1" })).fout);
  for (let i = 0; i < 205; i++) s.komt(`D${i}`, "vol", { fromMe: true, participant: MY_LID, participantAlt: undefined });
  await wait();
  assert.equal(s.seen.length, 0);
  s.world.hook = 200;
  await s.groep.tik();
  await s.groep.tik();
  assert.deepEqual(s.seen.map((x) => [x.soort, x.id]), [["melding", "afzender-V1"]]);
});

test("no own event from Baileys: the message is still in the history; refused and handed over late: nowhere", async (t) => {
  const s = await setup(t);
  s.world.echo = "nooit";
  const ok = await s.stuur("aangekomen");
  s.world.ack = "nee";
  await s.stuur("geweigerd");
  const id = s.sent[1]!.id;
  s.wa.ingest("messages.upsert", { type: "append", messages: [msg({ id, chat: GROUP, fromMe: true, participant: MY_LID, ts: now(), message: { conversation: "🤖 geweigerd" } })] });
  assert.equal((await s.tool("groep_lezen")).json.berichten.length, 1);
  const n = s.herstart();
  await n.start();
  await n.unlock();
  assert.deepEqual(n.wa.store!.db.prepare("SELECT id FROM messages").all(), [{ id: ok.json.bericht_id }]);
});

test("without an answer from WhatsApp the reader shows onbekend, not a delivered message", async (t) => {
  const s = await setup(t);
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  t.after(() => mock.timers.reset());
  s.world.ack = "stil";
  const p = s.groep.stuur({ tekst: "aangekomen?", omgeving: OMG, thread: DRAAD });
  for (let i = 0; i < 30; i++) await Promise.resolve();
  mock.timers.tick(21_000);
  assert.equal((await p).status, "onbekend");
  mock.timers.reset();
  assert.equal((await s.tool("groep_lezen")).json.berichten[0].status, "onbekend");
});

test("an edit is what gets quoted; a withdrawn message does not come back; a cleared chat is empty", async (t) => {
  const s = await setup(t);
  const key = { remoteJid: GROUP, participant: ANDER_LID, participantAlt: ANDER };
  s.komt("A1", "oud");
  s.wa.ingest("messages.update", [{ key: { id: "A1", ...key }, update: { message: { editedMessage: { message: { conversation: "nieuw" } } } } }]);
  await s.stuur("x", { citeer_bericht_id: "A1" });
  assert.equal((s.sent[0]!.quoted as unknown as { message: proto.IMessage }).message.conversation, "nieuw");
  await s.tool("groep_verwerkt", { bericht_id: "A1", uitkomst: "niets_nodig" });
  s.wa.ingest("messages.update", [{ key: { id: "A1", ...key }, update: { message: null, messageStubType: 1 } }]);
  s.komt("A1", "oud", { type: "append" });
  assert.ok(!(await s.tool("groep_lezen")).text.includes('"oud"'));
  s.wa.ingest("messages.delete", { jid: GROUP, all: true });
  assert.equal((await s.tool("groep_lezen")).json.berichten.length, 0);
});

test("withdrawn or handled while an earlier signal is under way: no signal for it", async (t) => {
  const s = await setup(t);
  s.world.hook = 500;
  s.komt("A1", "een");
  s.komt("A2", "twee");
  s.komt("A3", "drie", { ts: now() - 100 });
  await wait();
  s.world.hook = 200;
  s.world.bijHook = () => void s.groep.verwerkt({ bericht_id: "A2", uitkomst: "niets_nodig" });
  await s.groep.tik();
  assert.deepEqual(s.seen.map((x) => x.id), ["A1", "A3"], "in the order they came in");
});

test("a message that cannot be decrypted waits two minutes, and goes at once when it is readable", async (t) => {
  const s = await setup(t);
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => mock.timers.reset());
  const onleesbaar = (id: string) =>
    s.wa.ingest("messages.upsert", { type: "notify", messages: [{ ...msg({ id, chat: GROUP, participant: ANDER_LID, participantAlt: ANDER, ts: now(), message: null }), messageStubType: 2 }] });
  onleesbaar("A1");
  onleesbaar("A2");
  await wait();
  assert.equal(s.seen.length, 0);
  s.komt("A1", "nu wel");
  await wait();
  assert.deepEqual(s.seen.map((x) => x.id), ["A1"]);
  mock.timers.tick(121_000);
  await s.groep.tik();
  assert.deepEqual(s.seen.map((x) => x.id), ["A1", "A2"]);
  assert.deepEqual((await s.tool("groep_lezen")).json.berichten.map((b: { soort: string }) => b.soort).sort(), ["onleesbaar", "text"]);
});

test("nothing due: WhatsApp is not asked for the members every minute", async (t) => {
  const s = await setup(t);
  s.komt("A1", "hoi");
  await wait();
  const n = s.world.lookups;
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => mock.timers.reset());
  for (let i = 0; i < 8; i++) {
    mock.timers.tick(61_000);
    await s.groep.tik();
  }
  assert.equal(s.world.lookups, n);
});

test("back online: an open message from more than ten minutes ago gets a signal without waiting an hour", async (t) => {
  const s = await setup(t);
  s.komt("A1", "hoi");
  await wait();
  s.state.db.prepare("UPDATE groep_in SET seinen = 9, sein_op = sein_op - 700").run();
  await s.groep.tik();
  assert.equal(s.seen.length, 1);
  s.groep.verbonden();
  await wait();
  assert.equal(s.seen.length, 2);
});

test("agents stop holds for versturen_vrij in this group too", async (t) => {
  const s = await setup(t, { freePeople: [ANDER], freeGroups: [GROUP] });
  await s.unlock();
  s.wa.store!.upsertChat(GROUP, { name: "Agents" });
  const vrij = () => call(() => s.rt.makeServer(), "versturen_vrij", { aan: GROUP, naam: "Agents", tekst: "hoi" });
  assert.equal((await vrij()).fout, false, (await vrij()).text);
  const n = s.sent.length;
  s.komt("D1", "agents stop", { fromMe: true, participant: MY_LID, participantAlt: undefined });
  assert.match((await vrij()).text, /agents stop/);
  assert.equal(s.sent.length, n);
});

test("the members or the stop word change while a message is prepared: it does not leave", async (t) => {
  const s = await setup(t);
  await s.stuur("goed");
  assert.deepEqual(s.world.leden, [2]);
  s.world.bijVersturen = async () => {
    s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
    s.wa.ingest("group-participants.update", { id: GROUP, participants: [], action: "add" });
    await wait();
  };
  const r = await s.stuur("fout");
  assert.ok(r.fout && /veranderden/.test(r.text), r.text);
  await assert.rejects(s.wa.ledenVoorVerzending(GROUP), "a rejected list is never handed out");
  s.world.members.pop();
  s.groep.ledenGewijzigd();
  s.world.bijVersturen = () => void s.komt("D1", "agents stop", { fromMe: true, participant: MY_LID, participantAlt: undefined });
  assert.match((await s.stuur("fout")).text, /agents stop/);
  assert.equal(s.sent.length, 1);
});

test("agents stop while versturen_vrij fetches its attachment: it does not leave", async (t) => {
  const s = await setup(t, { freePeople: [ANDER], freeGroups: [GROUP], uploadsUrl: "http://uploads.test", uploadsToken: "geheim" });
  const stub = mock.method(globalThis, "fetch", (async () => {
    s.komt("D1", "agents stop", { fromMe: true, participant: MY_LID, participantAlt: undefined });
    return new Response("%PDF-1.7 x", { headers: { "content-type": "application/pdf", "x-upload-naam": "a.pdf", "x-upload-soort": "pdf", "x-upload-sha256": "ab" } });
  }) as typeof fetch);
  t.after(() => stub.mock.restore());
  await s.unlock();
  s.wa.store!.upsertChat(GROUP, { name: "Agents" });
  const r = await call(() => s.rt.makeServer(), "versturen_vrij", { aan: GROUP, naam: "Agents", tekst: "hoi", upload_id: "up_bestand1", bijlage_naam: "a.pdf" });
  assert.equal(stub.mock.callCount(), 1, r.text);
  assert.ok(s.groep.gestopt);
  assert.match(r.text, /agents stop/);
  assert.equal(s.sent.length, 0);
});

test("a late older edit to agents start does not undo a newer stop", async (t) => {
  const s = await setup(t);
  const dion = { fromMe: true, participant: MY_LID, participantAlt: undefined };
  s.komt("D1", "iets", { ...dion, ts: now() - 200 });
  s.komt("D2", "agents stop", { ...dion, ts: now() - 20 });
  const edit = (ts: number) =>
    s.wa.ingest("messages.update", [{ key: { id: "D1", remoteJid: GROUP, fromMe: true, participant: MY_LID }, update: { messageTimestamp: ts, message: { editedMessage: { message: { conversation: "agents start" } } } } }]);
  edit(now() - 100);
  assert.ok(s.groep.gestopt);
  edit(now());
  assert.ok(!s.groep.gestopt);
});

test("alleen_open never shows an unconfirmed sender; a checked one stays known after a restart", async (t) => {
  const s = await setup(t);
  s.world.members = [{ id: ME }, { id: ANDER }];
  s.world.hook = 500;
  await s.unlock();
  s.komt("A1", "van sherin");
  s.komt("V1", "van een vreemde", { participant: VREEMD_LID, participantAlt: undefined });
  await wait();
  s.state.db.prepare("UPDATE groep_in SET status = 'open' WHERE id = 'V1'").run();
  assert.ok(!(await s.tool("groep_lezen", { alleen_open: true })).text.includes("vreemde"));
  s.state.db.prepare("UPDATE groep_in SET status = 'onbekend' WHERE id = 'V1'").run();
  const n = s.herstart();
  await n.start();
  await n.unlock();
  const r = await n.tool("groep_lezen", { alleen_open: true });
  assert.deepEqual(r.json.berichten.map((b: { id: string; van: string }) => [b.id, b.van]), [["A1", "ander"]]);
});

test("sends from before this version count for the hourly limit after the first unlock", async (t) => {
  const s = await setup(t, { sendMaxPerHour: 1 });
  await s.unlock();
  s.wa.store!.db.prepare("INSERT INTO proposals(id, chat_jid, text, created_at, expires_at, status, decided_at, sent_id) VALUES ('P', ?, 'x', ?, ?, 'verstuurd', ?, 'OUD1')").run(PN, now(), now(), now() - 60);
  s.rt.lock();
  await s.unlock();
  assert.match((await s.stuur("twee")).text, /limiet per uur/);
});

test("a caption edit is quoted; our own withdrawn message and a cleared chat do not come back", async (t) => {
  const s = await setup(t);
  const foto = { message: { imageMessage: { mimetype: "image/jpeg", caption: "oud" } } as proto.IMessage };
  s.komt("F1", "", foto);
  s.wa.ingest("messages.update", [{ key: { id: "F1", remoteJid: GROUP, participant: ANDER_LID, participantAlt: ANDER }, update: { message: { editedMessage: { message: { imageMessage: { caption: "nieuw" } } } } } }]);
  const eigen = (await s.stuur("van ons", { citeer_bericht_id: "F1" })).json.bericht_id as string;
  assert.equal((s.sent[0]!.quoted as unknown as { message: proto.IMessage }).message.imageMessage?.caption, "nieuw");
  s.wa.ingest("messages.update", [{ key: { id: eigen, remoteJid: GROUP, fromMe: true, participant: MY_LID }, update: { message: null, messageStubType: 1 } }]);
  s.komt(eigen, "🤖 van ons", { fromMe: true, participant: MY_LID, participantAlt: undefined, type: "append" });
  assert.equal((await s.tool("groep_lezen")).json.berichten.length, 1);
  await wait();
  const n = s.seen.length;
  s.wa.ingest("chats.delete", [GROUP]);
  s.state.db.prepare("UPDATE groep_in SET sein_op = 0").run();
  await s.groep.tik();
  assert.equal(s.seen.length, n);
});

test("withdrawing a message does not lower the count of new threads", async (t) => {
  const s = await setup(t);
  s.komt("A1", "hoi");
  await s.tool("groep_verwerkt", { bericht_id: "A1", uitkomst: "nieuwe_thread", omgeving: OMG, thread: DRAAD });
  s.wa.ingest("messages.update", [{ key: { id: "A1", remoteJid: GROUP, participant: ANDER_LID, participantAlt: ANDER }, update: { message: null, messageStubType: 1 } }]);
  s.komt("A1", "hoi", { type: "append" });
  const r = await s.tool("groep_lezen");
  assert.deepEqual([r.json.nieuwe_threads_24u, r.json.berichten.length], [1, 0]);
});

test("a stranger who already left while the webhook was down is still reported", async (t) => {
  const s = await setup(t);
  s.world.hook = 503;
  s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
  s.wa.ingest("group-participants.update", { id: GROUP, participants: [], action: "add" });
  await wait();
  s.world.members.pop();
  s.wa.ingest("group-participants.update", { id: GROUP, participants: [], action: "remove" });
  await wait();
  s.world.hook = 200;
  await s.groep.tik();
  await s.groep.tik();
  assert.deepEqual(s.seen.map((x) => x.soort), ["melding"]);
});

test("WhatsApp counts more members than it shows: closed, with a warning", async (t) => {
  const s = await setup(t);
  s.world.size = 3;
  assert.ok((await s.stuur("x")).fout);
  await wait();
  assert.equal(s.sent.length, 0);
  assert.deepEqual(s.seen.map((x) => x.soort), ["melding"]);
});

test("undecryptable: hidden for two minutes, gone when it is a reaction, open again when text comes later", async (t) => {
  const s = await setup(t);
  const kapot = (id: string) => s.wa.ingest("messages.upsert", { type: "notify", messages: [{ ...msg({ id, chat: GROUP, participant: ANDER_LID, participantAlt: ANDER, ts: now(), message: null }), messageStubType: 2 }] });
  kapot("R1");
  kapot("A1");
  assert.equal((await s.tool("groep_lezen", { alleen_open: true })).json.berichten.length, 0);
  s.komt("R1", "", { message: { reactionMessage: { key: { id: "X", remoteJid: GROUP }, text: "👍" } } as proto.IMessage });
  assert.equal((s.state.db.prepare("SELECT count(*) AS n FROM groep_in").get() as { n: number }).n, 1);
  await s.tool("groep_verwerkt", { bericht_id: "A1", uitkomst: "vraag_aan_dion", omgeving: OMG, thread: DRAAD });
  s.komt("A1", "nu wel");
  await wait();
  assert.deepEqual(s.seen.map((x) => x.id), ["A1"]);
});

test("a send without any trace is listed as uncertain", async (t) => {
  const s = await setup(t);
  s.world.ack = "fout";
  const id = (await s.stuur("weg?")).json.bericht_id;
  assert.equal((await s.tool("groep_lezen")).json.verzending_onbekend[0].id, id);
});

test("a stranger's message that was given up on stays a stranger's after a restart", async (t) => {
  const s = await setup(t);
  await s.unlock();
  s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
  s.komt("V1", "tekst van een vreemde", { participant: VREEMD_LID, participantAlt: undefined });
  await wait();
  s.state.db.prepare("UPDATE groep_in SET binnen = binnen - 90000").run();
  s.groep.ledenGewijzigd();
  await s.groep.tik();
  s.world.members.pop();
  const n = s.herstart();
  await n.start();
  await n.unlock();
  assert.ok(!(await n.tool("groep_lezen")).text.includes("vreemde"));
  assert.equal((await n.tool("groep_verwerkt", { bericht_id: "V1", uitkomst: "niets_nodig" })).json.al_verwerkt, true);
});

test("sent again on request: only to the two people, and only while nobody else is in the group", async (t) => {
  const s = await setup(t);
  const id = (await s.stuur("van ons")).json.bericht_id as string;
  const vraag = (participant: string) => s.wa.opnieuw({ id, remoteJid: GROUP, fromMe: true, participant });
  assert.equal((await vraag("222222222222222:3@lid"))?.conversation, "🤖 van ons", "another device of the same person");
  assert.equal(await vraag(VREEMD_LID), undefined);
  assert.equal((await s.wa.ledenVoorVerzending(GROUP))?.participants.length, 2);
  await s.unlock();
  assert.equal(await s.wa.opnieuw({ id, remoteJid: PN, fromMe: true }), undefined, "from the store: not to another chat");
  assert.equal(await vraag(VREEMD_LID), undefined, "from the store: not to someone else");
  s.world.members.push({ id: VREEMD_LID, phoneNumber: VREEMD });
  s.groep.ledenGewijzigd();
  assert.equal(await vraag(ANDER_LID), undefined);
  await assert.rejects(s.wa.ledenVoorVerzending(GROUP));
  // Every other chat is as before.
  s.wa.store!.saveMessage(...eigen("P1"));
  assert.equal((await s.wa.opnieuw({ id: "P1", remoteJid: PN, fromMe: true }))?.conversation, "prive");
  assert.equal(await s.wa.ledenVoorVerzending("120363099999999999@g.us"), undefined);
});

test("agents stop during the upload of versturen_vrij stops it; what Dion approves goes on", async (t) => {
  const s = await setup(t, { freePeople: [ANDER], freeGroups: [GROUP] });
  await s.unlock();
  s.wa.store!.upsertChat(GROUP, { name: "Agents" });
  const naar = (tool: string) => call(() => s.rt.makeServer(), tool, { aan: GROUP, naam: "Agents", tekst: "hoi" });
  s.world.bijVersturen = () => void s.komt("D1", "agents stop", { fromMe: true, participant: MY_LID, participantAlt: undefined });
  assert.match((await naar("versturen_vrij")).text, /agents stop/);
  assert.equal(s.sent.length, 0);
  assert.equal((await naar("versturen")).fout, false);
  assert.equal(s.sent.length, 1);
});

test("a stop after the list was handed out: the outcome is uncertain, never 'nothing was sent'", async (t) => {
  const s = await setup(t);
  s.world.naLijst = async () => {
    s.komt("D1", "agents stop", { fromMe: true, participant: MY_LID, participantAlt: undefined });
    await assert.rejects(s.wa.ledenVoorVerzending(GROUP));
    throw new Error("connection lost");
  };
  const r = await s.stuur("kan weg zijn");
  assert.equal(r.json?.status, "onbekend", r.text);
  assert.ok(!s.state.isRefused(r.json.bericht_id));
});

test("not connected is an error, never an empty list", async (t) => {
  const s = await setup(t);
  s.wa.state = "verbinden" as never;
  assert.ok((await s.tool("groep_lezen")).fout);
  assert.ok((await s.stuur("x")).fout);
});

test("http: each token opens only its own endpoint", async (t) => {
  const s = await setup(t);
  const start = async (groep: Parameters<typeof startHttp>[5]) => {
    const srv = startHttp(s.cfg, pino({ level: "silent" }), () => s.rt.makeServer(), () => ({ ok: true }) as never, undefined, groep);
    if (!srv.listening) await new Promise((r) => srv.once("listening", r));
    t.after(() => void srv.close());
    return (srv.address() as AddressInfo).port;
  };
  const port = await start({ token: TOKEN, makeServer: () => s.groep.makeServer() });
  const status = async (p: number, route: string, token: string) =>
    (await fetch(`http://127.0.0.1:${p}${route}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" })).status;
  assert.equal(await status(port, "/mcp", TOKEN), 401);
  assert.equal(await status(port, "/groep/mcp", s.cfg.token), 401);
  assert.notEqual(await status(port, "/mcp", s.cfg.token), 401);
  assert.equal(await status(await start(null), "/groep/mcp", TOKEN), 404);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/groep/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), ["groep_lezen", "groep_sturen", "groep_verwerkt"]);
  await client.close();
});

test("config: all or nothing, and no weak or shared token", () => {
  const good = { WA_GROEP_JID: GROUP, WA_GROEP_PERSOON: "31611111111", WA_GROEP_TOKEN: TOKEN, WA_GROEP_WEBHOOK_URL: HOOK, WA_GROEP_WEBHOOK_SECRET: SECRET };
  assert.equal(groepConfig({}), null);
  assert.equal(groepConfig(good)!.persoon, ANDER);
  for (const k of Object.keys(good)) assert.throws(() => groepConfig({ ...good, [k]: "" }), new RegExp(k));
  const bad = { WA_GROEP_JID: PN, WA_GROEP_PERSOON: "+31 6", WA_GROEP_TOKEN: "kort", WA_GROEP_WEBHOOK_URL: "http://hook.test/pad", WA_GROEP_WEBHOOK_SECRET: "kort" };
  for (const [k, v] of Object.entries(bad)) assert.throws(() => groepConfig({ ...good, [k]: v }), new RegExp(k));
  assert.throws(() => groepConfig({ ...good, WA_MCP_TOKEN: TOKEN }), /differ/);
});
