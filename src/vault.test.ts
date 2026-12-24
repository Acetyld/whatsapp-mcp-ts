import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Long from "long";
import { openAuthDb, openDb, rekeyFile } from "./db.ts";
import { Inbox } from "./inbox.ts";
import { makeLogger } from "./log.ts";
import { LOCKED_TEXT, Runtime } from "./runtime.ts";
import { State } from "./state.ts";
import { msg, PN, testConfig } from "./test-helpers.ts";
import { Vault, VaultError } from "./vault.ts";
import {
  answerChallenge,
  fileOpen,
  fileSeal,
  INFO,
  isSealedFile,
  newKeyPair,
  open,
  packSecret,
  privateFromX963,
  privateToX963,
  publicFromX963,
  publicToX963,
  seal,
  subKey,
  type KeyPair,
  type Sealed,
} from "./vaultcrypto.ts";
import { WhatsApp } from "./wa.ts";

const pubB64 = (k: KeyPair) => publicToX963(k.publicKey).toString("base64");
const tmp = () => mkdtempSync(path.join(tmpdir(), "wa-vault-"));
const fileHas = (file: string, text: string) => existsSync(file) && readFileSync(file).includes(text);
const dirHas = (dir: string, text: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .some((e) => fileHas(path.join(e.parentPath, e.name), text));

// ---------- the cryptography ----------

test("seal and open: the right keys open it, anything else does not", () => {
  const a = newKeyPair();
  const b = newKeyPair();
  const other = newKeyPair();
  const sealed = seal([a.publicKey, b.publicKey], "info", Buffer.from("geheim"));
  assert.equal(open([a.privateKey, b.privateKey], "info", sealed).toString(), "geheim");
  assert.throws(() => open([a.privateKey, other.privateKey], "info", sealed));
  assert.throws(() => open([b.privateKey, a.privateKey], "info", sealed), "the order of the keys matters");
  assert.throws(() => open([a.privateKey], "info", sealed), "one key of two is not enough");
  assert.throws(() => open([a.privateKey, b.privateKey], "other info", sealed));
  const ct = Buffer.from(sealed.ct, "base64");
  ct[0] = ct[0]! ^ 1;
  assert.throws(() => open([a.privateKey, b.privateKey], "info", { ...sealed, ct: ct.toString("base64") }));
});

test("keys survive their text form", () => {
  const k = newKeyPair();
  const pub = publicFromX963(pubB64(k));
  const priv = privateFromX963(privateToX963(k.privateKey));
  assert.equal(open([priv], "i", seal([pub], "i", Buffer.from("x"))).toString(), "x");
  assert.throws(() => publicFromX963(Buffer.alloc(65).toString("base64")));
});

test("a stored file is sealed with a key and left alone without one", () => {
  const key = subKey(Buffer.alloc(32, 7), INFO.media);
  const sealed = fileSeal(key, Buffer.from("fotobytes"));
  assert.ok(isSealedFile(sealed));
  assert.ok(!sealed.includes("fotobytes"));
  assert.equal(fileOpen(key, sealed).toString(), "fotobytes");
  assert.throws(() => fileOpen(subKey(Buffer.alloc(32, 8), INFO.media), sealed));
  assert.throws(() => fileOpen(null, sealed), /versleuteld/);
  // A file from before the vault.
  assert.equal(fileOpen(key, Buffer.from("oud bestand")).toString(), "oud bestand");
  assert.equal(fileSeal(null, Buffer.from("zonder kluis")).toString(), "zonder kluis");
});

// ---------- the vault file and the unlock ----------

function newVault(mode: "proef" | "actief" = "actief") {
  const dir = tmp();
  const phone = newKeyPair();
  const recovery = newKeyPair();
  const { vault, master } = Vault.create(dir, { phonePub: pubB64(phone), recoveryPub: pubB64(recovery), mode });
  return { dir, phone, recovery, vault, master };
}

test("the phone's answer opens the vault, once", () => {
  const { dir, phone, vault, master } = newVault();
  assert.ok(!fileHas(Vault.path(dir), master.toString("base64")), "the master key is not in vault.json");
  const reloaded = Vault.load(dir)!;
  const ch = reloaded.challenge();
  const reply = answerChallenge(phone.privateKey, INFO.wrapPhone, ch);
  const got = reloaded.accept(ch.cid, reply);
  assert.ok(got.equals(master));
  assert.throws(() => reloaded.accept(ch.cid, reply), VaultError, "the same answer does not work twice");
  const keys = reloaded.keys(got);
  assert.equal(keys.db.length, 32);
  assert.ok(!keys.db.equals(keys.media) && !keys.db.equals(keys.auth));
});

test("the recovery key opens it too, the wrong key does not", () => {
  const { recovery, vault, master } = newVault();
  const ch = vault.challenge("recovery");
  assert.ok(vault.accept(ch.cid, answerChallenge(recovery.privateKey, INFO.wrapRecovery, ch)).equals(master));
  const ch2 = vault.challenge();
  assert.throws(() => answerChallenge(newKeyPair().privateKey, INFO.wrapPhone, ch2));
});

test("a relay that swaps the request key gets nothing, and neither does the server", () => {
  const { phone, vault } = newVault();
  const ch = vault.challenge();
  const attacker = newKeyPair();
  // Whoever carries the request to the phone puts its own key in place of the server's.
  const reply = answerChallenge(phone.privateKey, INFO.wrapPhone, { ...ch, eph: pubB64(attacker) });
  assert.throws(() => open([attacker.privateKey, attacker.privateKey], INFO.reply(ch.cid), reply));
  assert.throws(() => open([attacker.privateKey], INFO.reply(ch.cid), reply));
  assert.throws(() => vault.accept(ch.cid, reply), VaultError);
});

test("a relay that swaps the envelope only gets back what it put in", () => {
  const { phone, vault, master } = newVault();
  const ch = vault.challenge();
  const attacker = newKeyPair();
  const fakeMaster = Buffer.alloc(32, 9);
  // An envelope the attacker made for the phone, with its own reply key inside.
  const fakeWrap = seal([phone.publicKey], INFO.wrapPhone, packSecret(fakeMaster, attacker.publicKey));
  const eph = newKeyPair();
  const reply = answerChallenge(phone.privateKey, INFO.wrapPhone, { cid: ch.cid, wrap: fakeWrap, eph: pubB64(eph) });
  const got = open([attacker.privateKey, eph.privateKey], INFO.reply(ch.cid), reply);
  assert.ok(got.equals(fakeMaster) && !got.equals(master), "the real master key never left the phone's envelope");
  assert.throws(() => vault.accept(ch.cid, reply), VaultError);
});

test("an answer for another request or after the time limit is refused", () => {
  const { phone, vault } = newVault();
  const a = vault.challenge();
  const b = vault.challenge();
  assert.throws(() => vault.accept(b.cid, answerChallenge(phone.privateKey, INFO.wrapPhone, a)), VaultError);
  const c = vault.challenge("phone", 1_000);
  assert.throws(() => vault.accept(c.cid, answerChallenge(phone.privateKey, INFO.wrapPhone, c), 1_000 + 11 * 60_000), /verlopen/);
});

test("a damaged vault.json stops the load instead of looking like no vault", () => {
  const { dir } = newVault();
  writeFileSync(Vault.path(dir), "{}");
  assert.throws(() => Vault.load(dir), VaultError);
  assert.equal(Vault.load(tmp()), null);
});

// ---------- the sealed inbox ----------

test("the inbox keeps events sealed and gives them back in order", () => {
  const { dir, vault, master } = newVault();
  const inbox = new Inbox(dir, vault.inboxPublic);
  inbox.append("a", { text: "geheimbericht", bytes: Buffer.from([1, 2, 3]), ts: Long.fromNumber(1_765_000_123) }, 1_765_000_000);
  inbox.append("b", ["tweede"], 1_765_000_001);
  assert.ok(!fileHas(inbox.file, "geheimbericht"));
  assert.equal(inbox.count(), 2);
  const { events, unreadable } = inbox.read(vault.keys(master).inbox);
  assert.equal(unreadable, 0);
  assert.deepEqual(events.map((e) => [e.event, e.at]), [["a", 1_765_000_000], ["b", 1_765_000_001]]);
  const a = events[0]!.arg as { text: string; bytes: Buffer; ts: number };
  assert.equal(a.text, "geheimbericht");
  assert.ok(Buffer.isBuffer(a.bytes) && a.bytes.equals(Buffer.from([1, 2, 3])));
  assert.equal(a.ts, 1_765_000_123);
  inbox.clear();
  assert.equal(inbox.count(), 0);
});

test("the inbox drops what is past the retention period and sets aside what it cannot read", () => {
  const { dir, vault, master } = newVault();
  const inbox = new Inbox(dir, vault.inboxPublic);
  const day = 86_400;
  const now = 1_765_000_000;
  inbox.append("oud", 1, now - 100 * day);
  inbox.append("nieuw", 2, now - 1 * day);
  assert.equal(inbox.prune(90, now * 1000), 1);
  writeFileSync(inbox.file, `${readFileSync(inbox.file, "utf8")}{"d":"2026-12-01","s":{"epk":"x","n":"y","ct":"z"}}\n`);
  const r = inbox.read(vault.keys(master).inbox);
  assert.deepEqual(r.events.map((e) => e.event), ["nieuw"]);
  assert.equal(r.unreadable, 1);
  assert.ok(existsSync(`${inbox.file}.unreadable`));
});

// ---------- the encrypted databases ----------

test("an encrypted database shows no text on disk and needs its key", () => {
  const dir = tmp();
  const key = subKey(Buffer.alloc(32, 3), INFO.db);
  const db = openDb(dir, key);
  db.prepare("INSERT INTO meta(key, value) VALUES ('k', 'geheimwoordxyzzy')").run();
  db.prepare("INSERT INTO chats(jid, name, is_group) VALUES ('31600000001@s.whatsapp.net', 'Naamvaniemand', 0)").run();
  assert.equal(dirHas(dir, "geheimwoordxyzzy"), false, "not in the file and not in the WAL");
  db.close();
  assert.equal(dirHas(dir, "Naamvaniemand"), false);
  assert.equal(dirHas(dir, "SQLite format 3"), false);
  assert.throws(() => openDb(dir, subKey(Buffer.alloc(32, 4), INFO.db)));
  assert.throws(() => openDb(dir, null));
  const again = openDb(dir, key);
  assert.equal((again.prepare("SELECT value FROM meta WHERE key = 'k'").get() as { value: string }).value, "geheimwoordxyzzy");
  again.close();
});

test("an existing database is encrypted in place and can be decrypted again", () => {
  const dir = tmp();
  const plain = openDb(dir, null);
  plain.prepare("INSERT INTO meta(key, value) VALUES ('k', 'geheimwoordxyzzy')").run();
  plain.close();
  const file = path.join(dir, "whatsapp.db");
  assert.ok(dirHas(dir, "geheimwoordxyzzy"));
  const key = subKey(Buffer.alloc(32, 5), INFO.db);
  rekeyFile(file, null, key);
  assert.equal(dirHas(dir, "geheimwoordxyzzy"), false);
  const enc = openDb(dir, key);
  assert.equal((enc.prepare("SELECT value FROM meta WHERE key = 'k'").get() as { value: string }).value, "geheimwoordxyzzy");
  // The search index works on the encrypted file.
  assert.equal((enc.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'niets'").get() as { n: number }).n, 0);
  enc.close();
  rekeyFile(file, key, null);
  const back = openDb(dir, null);
  assert.equal((back.prepare("SELECT value FROM meta WHERE key = 'k'").get() as { value: string }).value, "geheimwoordxyzzy");
  back.close();
});

test("the login database is encrypted with its own key", () => {
  const dir = tmp();
  const key = subKey(Buffer.alloc(32, 6), INFO.auth);
  const db = openAuthDb(dir, key);
  db.exec("CREATE TABLE creds (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.prepare("INSERT INTO creds VALUES ('c', 'loginsleutelxyzzy')").run();
  db.close();
  assert.equal(dirHas(dir, "loginsleutelxyzzy"), false);
  assert.throws(() => openAuthDb(dir, subKey(Buffer.alloc(32, 6), INFO.db)));
});

// ---------- open and locked ----------

/** A WhatsApp without a socket: start only marks it started. */
class FakeWa extends WhatsApp {
  startedAt: number | null = null;
  override get started(): boolean {
    return this.startedAt !== null;
  }
  override async start(): Promise<void> {
    if (this.authKey === null) throw new Error("no key");
    // What the real start does first: open the login database with the key it has.
    openAuthDb(this.cfg.dataDir, this.authKey).close();
    this.startedAt = Date.now();
  }
  override async suspend(): Promise<void> {
    this.startedAt = null;
  }
}

function runtime(mode: "geen" | "proef" | "actief") {
  const v = mode === "geen" ? null : newVault(mode);
  const cfg = testConfig(v ? { dataDir: v.dir } : {});
  const log = makeLogger("silent");
  const state = State.open(cfg.dataDir);
  const wa = new FakeWa(cfg, log, state);
  const rt = new Runtime({ cfg, log, state, vault: v?.vault ?? null, wa });
  const unlock = (holder: "phone" | "recovery" = "phone") => {
    const ch = rt.challenge(holder);
    const key = holder === "phone" ? v!.phone.privateKey : v!.recovery.privateKey;
    return rt.unlock(ch.cid, answerChallenge(key, holder === "phone" ? INFO.wrapPhone : INFO.wrapRecovery, ch));
  };
  return { rt, wa, cfg, state, unlock, v };
}

// Recent, so the retention prune at each unlock leaves them alone.
const T0 = Math.floor(Date.now() / 1000) - 3600;
const text = (id: string, body: string, ts = T0) => ({
  type: "notify",
  messages: [msg({ id, chat: PN, ts, message: { conversation: body } })],
});

async function callTool(rt: Runtime, name: string, args: Record<string, unknown> = {}) {
  const server = rt.makeServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const tools = await client.listTools();
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  await client.close();
  return { tools: tools.tools.map((t) => t.name), res };
}

test("without a vault the server is open from the start, as before", async () => {
  const { rt, wa, cfg } = runtime("geen");
  await rt.start();
  assert.ok(wa.started);
  assert.deepEqual({ ...rt.status(), wachtend: 0 }, { vault: "geen", open: true, until: null, login: true, wachtend: 0, proef_ok: null });
  wa.ingest("messages.upsert", text("P1", "gewoon bericht"));
  assert.ok(dirHas(cfg.dataDir, "gewoon bericht"), "stored in the clear, as today");
  assert.equal(rt.lock(), false, "nothing to lock");
  assert.throws(() => rt.challenge(), VaultError);
  rt.close();
});

test("practice mode: nothing is encrypted, the unlock is only checked", async () => {
  const { rt, wa, unlock, cfg } = runtime("proef");
  await rt.start();
  assert.ok(wa.started);
  assert.equal(rt.status().proef_ok, null);
  wa.ingest("messages.upsert", text("P2", "proefbericht"));
  assert.ok(dirHas(cfg.dataDir, "proefbericht"));
  const s = await unlock();
  assert.equal(s.vault, "proef");
  assert.ok(s.open && typeof s.proef_ok === "number");
  assert.equal(rt.lock(), false);
  rt.close();
});

test("an active vault starts locked, seals what comes in, and stores it at the unlock", async () => {
  const { rt, wa, unlock, cfg, v } = runtime("actief");
  await rt.start();
  assert.equal(wa.started, false, "no login without the key");
  assert.deepEqual(rt.status(), { vault: "actief", open: false, until: null, login: false, wachtend: 0, proef_ok: null });

  // Events from an earlier run of the process, sealed while locked.
  wa.sink!("messages.upsert", { type: "notify", messages: [] }, T0);
  wa.ingest("messages.upsert", text("L1", "sealedbericht een"));
  wa.ingest("messages.upsert", text("L2", "sealedbericht twee", T0 + 10));
  wa.ingest("messages.delete", { keys: [{ id: "L2", remoteJid: PN, fromMe: false }] }, T0 + 20);
  wa.ingest("contacts.upsert", [{ id: PN, name: "Naamvaniemand" }]);
  assert.equal(rt.status().wachtend, 5);
  assert.equal(dirHas(cfg.dataDir, "sealedbericht"), false);
  assert.equal(dirHas(cfg.dataDir, "Naamvaniemand"), false);
  assert.ok(wa.lastInboundAt, "the health figure still moves while locked");

  const locked = await callTool(rt, "chats");
  assert.ok(locked.tools.includes("chats") && locked.tools.includes("status"), "the tools stay listed while locked");
  assert.equal(locked.res.isError, true);
  assert.equal(locked.res.content[0]!.text, LOCKED_TEXT);
  const change = await callTool(rt, "chat_afhandelen", { chat: PN, laatste_bericht_id: "L1" });
  assert.equal(change.res.content[0]!.text, LOCKED_TEXT, "a locked vault changes no chat either");

  const s = await unlock();
  assert.ok(s.open && s.login && s.until! > Date.now() + 3.9 * 3600_000 && s.until! <= Date.now() + 4 * 3600_000);
  assert.equal(s.wachtend, 0);
  assert.ok(wa.started);
  const store = rt.session!.store;
  assert.equal(store.getMessageRow("L1")?.text, "sealedbericht een");
  const l2 = store.getMessageRow("L2")!;
  assert.ok(l2.deleted_at === T0 + 20 && l2.text === null, "the delete kept the time it came in");
  assert.equal(dirHas(cfg.dataDir, "sealedbericht"), false, "stored, but not readable on disk");
  assert.equal(dirHas(cfg.dataDir, "Naamvaniemand"), false);

  const open = await callTool(rt, "chats");
  assert.notEqual(open.res.isError, true);
  assert.ok(open.res.content[0]!.text.includes("Naamvaniemand"));

  // While open, events are stored at once.
  wa.ingest("messages.upsert", text("O1", "open bericht"));
  assert.equal(store.getMessageRow("O1")?.text, "open bericht");
  assert.equal(rt.status().wachtend, 0);

  assert.equal(rt.lock(), true);
  assert.deepEqual({ ...rt.status() }, { vault: "actief", open: false, until: null, login: true, wachtend: 0, proef_ok: null });
  assert.throws(() => store.getMessageRow("O1"), "the database handle is closed");
  wa.ingest("messages.upsert", text("L3", "na het sluiten"));
  assert.equal(rt.status().wachtend, 1);
  assert.equal((await callTool(rt, "chats")).res.content[0]!.text, LOCKED_TEXT);

  // The recovery key opens it as well, and what was stored before is still there.
  await unlock("recovery");
  assert.equal(rt.session!.store.getMessageRow("L3")?.text, "na het sluiten");
  assert.equal(rt.session!.store.getMessageRow("O1")?.text, "open bericht");
  assert.ok(v);
  rt.close();
});

test("a second approval while open starts the window anew, a wrong answer changes nothing", async () => {
  const { rt, unlock } = runtime("actief");
  await rt.start();
  const first = await unlock();
  const session = rt.session;
  await new Promise((r) => setTimeout(r, 5));
  const second = await unlock();
  assert.ok(second.until! > first.until!);
  assert.equal(rt.session, session, "the same open database");
  const ch = rt.challenge();
  await assert.rejects(() => rt.unlock(ch.cid, { epk: "x", n: "y", ct: "z" }), VaultError);
  assert.ok(rt.status().open);
  rt.close();
});

test("the window ends on its own", async () => {
  const { rt, unlock } = runtime("actief");
  (rt.cfg as { vaultHours: number }).vaultHours = 0.00001; // 36 ms
  await rt.start();
  await unlock();
  assert.ok(rt.status().open);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(rt.status().open, false);
  rt.close();
});

test("from practice to active encrypts what is on disk, and the way back decrypts it", async () => {
  const { rt, wa, cfg, v } = runtime("proef");
  // A login database and a stored photo from before the vault.
  const auth = openAuthDb(cfg.dataDir, null);
  auth.exec("CREATE TABLE creds (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  auth.prepare("INSERT INTO creds VALUES ('c', 'loginsleutelxyzzy')").run();
  auth.close();
  await rt.start();
  wa.ingest("messages.upsert", text("A1", "platbericht voor de kluis"));
  const mediaDir = path.join(cfg.dataDir, "media");
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(path.join(mediaDir, "A1.jpg"), "platte fotobytes");
  assert.ok(dirHas(cfg.dataDir, "platbericht") && dirHas(cfg.dataDir, "loginsleutelxyzzy") && dirHas(cfg.dataDir, "platte fotobytes"));

  const answer = (holder: "phone" | "recovery") => {
    const ch = rt.challenge(holder);
    const key = holder === "phone" ? v!.phone.privateKey : v!.recovery.privateKey;
    return [ch.cid, answerChallenge(key, holder === "phone" ? INFO.wrapPhone : INFO.wrapRecovery, ch)] as const;
  };
  await assert.rejects(() => rt.deactivate(...answer("recovery")), /niet actief/);
  const s = await rt.activate(...answer("recovery"));
  assert.deepEqual([s.vault, s.open, s.login], ["actief", true, true]);
  assert.equal(Vault.load(cfg.dataDir)!.mode, "actief");
  for (const plain of ["platbericht", "loginsleutelxyzzy", "platte fotobytes", "SQLite format 3"]) {
    // state.db stays plain on purpose; it holds no content.
    const leaked = readdirSync(cfg.dataDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith("state.db"))
      .some((e) => fileHas(path.join(e.parentPath, e.name), plain));
    assert.equal(leaked, false, `${plain} is still readable on disk`);
  }
  assert.equal(rt.session!.store.getMessageRow("A1")?.text, "platbericht voor de kluis");
  await assert.rejects(() => rt.activate(...answer("phone")), /al actief/);

  // Locked, a message comes in; the way back stores it and decrypts everything.
  rt.lock();
  wa.ingest("messages.upsert", text("A2", "tijdens de kluis"));
  const back = await rt.deactivate(...answer("phone"));
  assert.deepEqual([back.vault, back.open, back.until], ["proef", true, null]);
  assert.equal(rt.session!.store.getMessageRow("A2")?.text, "tijdens de kluis");
  assert.equal(readFileSync(path.join(mediaDir, "A1.jpg"), "utf8"), "platte fotobytes");
  rt.close();
  const plainAuth = openAuthDb(cfg.dataDir, null);
  assert.equal((plainAuth.prepare("SELECT value FROM creds").get() as { value: string }).value, "loginsleutelxyzzy");
  plainAuth.close();
  assert.equal((openDb(cfg.dataDir, null).prepare("SELECT text FROM messages WHERE id = 'A1'").get() as { text: string }).text, "platbericht voor de kluis");
});

test("a switch to active that was cut short is finished by the next unlock", async () => {
  const { rt, wa, cfg, v, unlock } = runtime("proef");
  await rt.start();
  wa.ingest("messages.upsert", text("C1", "halverwege bericht"));
  rt.close();
  // The mode was written, the files were not encrypted yet, and the process died.
  v!.vault.setMode("actief");
  const log = makeLogger("silent");
  const state2 = State.open(cfg.dataDir);
  const wa2 = new FakeWa(cfg, log, state2);
  const rt2 = new Runtime({ cfg, log, state: state2, vault: Vault.load(cfg.dataDir), wa: wa2 });
  await rt2.start();
  assert.equal(rt2.status().open, false);
  const ch = rt2.challenge();
  await rt2.unlock(ch.cid, answerChallenge(v!.phone.privateKey, INFO.wrapPhone, ch));
  assert.equal(rt2.session!.store.getMessageRow("C1")?.text, "halverwege bericht");
  assert.equal(dirHas(cfg.dataDir, "halverwege bericht"), false);
  rt2.close();
  void unlock;
});

test("the vectors the Dion app checks itself against still hold", () => {
  const vectors = JSON.parse(readFileSync(new URL("./vault-vectors.json", import.meta.url), "utf8")) as {
    name: string; phonePrivate: string; replyPrivate: string; ephPrivate: string; master: string;
    challenge: { cid: string; eph: string; wrap: Sealed };
  }[];
  assert.ok(vectors.length >= 3);
  for (const v of vectors) {
    const reply = answerChallenge(privateFromX963(v.phonePrivate), INFO.wrapPhone, v.challenge);
    const master = open([privateFromX963(v.replyPrivate), privateFromX963(v.ephPrivate)], INFO.reply(v.challenge.cid), reply);
    assert.equal(master.toString("base64"), v.master, v.name);
  }
});

test("a long question stays valid for hours, a normal one lapses after ten minutes", () => {
  const dir = tmp();
  const phone = newKeyPair();
  const { vault, master } = Vault.create(dir, {
    phonePub: publicToX963(phone.publicKey).toString("base64"),
    recoveryPub: publicToX963(newKeyPair().publicKey).toString("base64"),
    mode: "actief",
  });
  const t = 1_800_000_000_000;
  const long = vault.challenge("phone", t, true);
  const short = vault.challenge("phone", t);
  const sixHours = t + 6 * 3_600_000;
  assert.throws(() => vault.accept(short.cid, answerChallenge(phone.privateKey, INFO.wrapPhone, short), sixHours));
  assert.ok(vault.accept(long.cid, answerChallenge(phone.privateKey, INFO.wrapPhone, long), sixHours).equals(master));
  const late = vault.challenge("phone", t, true);
  assert.throws(() => vault.accept(late.cid, answerChallenge(phone.privateKey, INFO.wrapPhone, late), t + 13 * 3_600_000));
});
