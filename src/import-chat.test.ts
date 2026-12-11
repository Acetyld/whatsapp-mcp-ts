import assert from "node:assert/strict";
import { test } from "node:test";
import { openMemoryDb } from "./db.ts";
import { parseExport, plan } from "./import-chat.ts";
import { Queries } from "./queries.ts";
import { Store } from "./store.ts";

const G = "120363000000000000@g.us";
const EXPORT = [
  "[9/18/26, 13:09:01] Groep X: \u200eBerichten en oproepen worden end-to-end versleuteld.",
  "[9/18/26, 13:09:45] Dion: Hey @\u2068Petrik\u00a0Woudsma\u2069 stuur alles hier",
  "[9/18/26, 13:14:14] Melle: \u200eJe hebt Melle toegevoegd.",
  "[9/18/26, 13:15:00] Petrik: eerste regel",
  "tweede regel \u200e<Dit bericht is bewerkt>",
  "\u200e[9/21/26, 12:17:57] Petrik: kijk \u200e<bijgevoegd: 00000017-PHOTO-2026-09-21-12-17-57.jpg>",
  "\u200e[9/21/26, 12:18:00] Dion: \u200e<bijgevoegd: 00000018-lijst.xlsx>",
  "[9/30/26, 09:51:05] Dion: \u200eJe hebt dit bericht verwijderd.",
  "[9/30/26, 09:51:06] Petrik: ok",
  "[9/30/26, 09:51:06] Petrik: ok",
  "\u200e[9/30/26, 10:00:00] Petrik: \u200e<bijgevoegd: 00000104-AUDIO-2026-09-30-10-00-00.opus>",
  "\u200e[9/30/26, 10:01:00] Dion: \u200e<bijgevoegd: 00000105-VIDEO-2026-09-30-10-01-00.mp4>",
].join("\n");
const NAMES = { Dion: "me", Petrik: "31611111111@s.whatsapp.net", Melle: "31622222222@s.whatsapp.net" };

test("parseExport reads messages, multi-line text, attachments, edits, deletes and system lines", () => {
  const m = parseExport(EXPORT, "Groep X");
  assert.equal(m.length, 11);
  assert.equal(m[0]!.system, true);
  assert.equal(m[1]!.text, "Hey @Petrik Woudsma stuur alles hier");
  assert.equal(m[2]!.system, true);
  assert.equal(m[3]!.text, "eerste regel\ntweede regel");
  assert.equal(m[3]!.edited, true);
  assert.equal(m[4]!.attachment, "00000017-PHOTO-2026-09-21-12-17-57.jpg");
  assert.equal(m[4]!.text, "kijk");
  assert.equal(m[6]!.deleted, true);
  assert.equal(new Date(m[1]!.ts * 1000).getMonth(), 8);
});

test("plan maps senders, kinds and stable ids, and refuses unknown names", () => {
  const p = plan(parseExport(EXPORT, "Groep X"), G, NAMES);
  assert.equal(p.length, 9);
  assert.equal(p[7]!.p.kind, "voice");
  assert.equal(p[7]!.p.mediaType, "audio/ogg");
  assert.equal(p[7]!.media, "00000104-AUDIO-2026-09-30-10-00-00.opus");
  assert.equal(p[8]!.p.kind, "video");
  assert.equal(p[8]!.p.fileName, null);
  assert.equal(p[0]!.p.fromMe, true);
  assert.equal(p[2]!.p.kind, "image");
  assert.equal(p[2]!.media, "00000017-PHOTO-2026-09-21-12-17-57.jpg");
  assert.equal(p[3]!.p.kind, "document");
  assert.equal(p[3]!.p.fileName, "00000018-lijst.xlsx");
  // Two identical messages in the same second keep both, with different ids.
  assert.notEqual(p[5]!.p.id, p[6]!.p.id);
  assert.deepEqual(
    plan(parseExport(EXPORT, "Groep X"), G, NAMES).map((x) => x.p.id),
    p.map((x) => x.p.id),
  );
  assert.throws(() => plan(parseExport(EXPORT, "Groep X"), G, { Dion: "me" }), /onbekende afzenders.*: Petrik/);
});

test("imported messages are stored once, readable, and kept by the retention prune", () => {
  const store = new Store(openMemoryDb());
  const planned = plan(parseExport(EXPORT, "Groep X"), G, NAMES);
  for (const x of planned) {
    assert.equal(store.saveMessage(x.p, null), true);
    if (x.deleted) store.applyRevoke(x.p.id, x.p.ts);
  }
  assert.equal(planned.every((x) => !store.saveMessage(x.p, null)), true);
  store.prune(1);
  const out = new Queries(store).messages(G, { limit: 50 }).berichten;
  assert.equal(out.length, 9);
  assert.equal(out[0]!.van, "ik");
});

const WEB_EXPORT = [
  "Berichten en gesprekken worden end-to-end versleuteld. Niemand buiten deze chat kan ze lezen.",
  "[9/9/26, 3:00:45 PM] - Jij heeft de groep gemaakt",
  "[9/9/26, 3:00:57 PM] Jij: Goedemiddag,",
  "",
  "tweede alinea",
  "[9/10/26, 12:05:00 AM] Wietse: <afbeelding weggelaten> Ik zie dat t al goed staat",
  "[9/10/26, 12:30:00 PM] - [Systeemmelding]",
  "[9/10/26, 12:31:00 PM] Lara: Dit chatbericht is verwijderd",
  "[9/10/26, 12:32:00 PM] Onbekend Iemand: <document weggelaten>",
  "[9/10/26, 12:33:00 PM] Lara: <video weggelaten>",
].join("\n");

test("parseExport reads a WhatsApp Web export: AM/PM times, system lines, omitted media", () => {
  const m = parseExport(WEB_EXPORT);
  assert.equal(m.length, 5);
  assert.equal(m[0]!.sender, "Jij");
  assert.equal(m[0]!.text, "Goedemiddag,\n\ntweede alinea");
  assert.equal(new Date(m[0]!.ts * 1000).getHours(), 15);
  assert.equal(new Date(m[1]!.ts * 1000).getHours(), 0);
  assert.equal(new Date(m[2]!.ts * 1000).getHours(), 12);
  assert.deepEqual([m[1]!.omitted, m[1]!.text], ["afbeelding", "Ik zie dat t al goed staat"]);
  assert.equal(m[2]!.deleted, true);
  assert.equal(m[3]!.omitted, "document");
  assert.equal(m[3]!.empty, false);
});

test("plan stores omitted media as its kind without a file", () => {
  const L = "31644444444@s.whatsapp.net";
  const p = plan(parseExport(WEB_EXPORT), G, { Jij: "me", Wietse: "31633333333@s.whatsapp.net", Lara: L, "Onbekend Iemand": L });
  assert.deepEqual(
    p.map((x) => [x.p.kind, x.media, x.p.senderJid]),
    [
      ["text", null, null],
      ["image", null, "31633333333@s.whatsapp.net"],
      ["text", null, L],
      ["document", null, L],
      ["video", null, L],
    ],
  );
  assert.equal(p[0]!.p.fromMe, true);
  assert.throws(() => plan(parseExport(WEB_EXPORT), G, { Jij: "me" }), /onbekende afzenders/);
});

test("runImport with a vault key stores the export's files sealed, without one as they are", async () => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { runImport } = await import("./import-chat.ts");
  const { fileOpen, isSealedFile } = await import("./vaultcrypto.ts");
  for (const key of [Buffer.alloc(32, 7), null]) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "wa-imp-"));
    const dir = path.join(dataDir, "import-x");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "_chat.txt"), EXPORT);
    writeFileSync(path.join(dir, "names.json"), JSON.stringify(NAMES));
    writeFileSync(path.join(dir, "00000017-PHOTO-2026-09-21-12-17-57.jpg"), "fotobytes uit de export");
    const store = new Store(openMemoryDb());
    const dry = runImport(store, dataDir, key, { dir, chat: G, names: path.join(dir, "names.json"), dry: true });
    assert.equal(dry.dry, true);
    const r = runImport(store, dataDir, key, { dir, chat: G, names: path.join(dir, "names.json") });
    assert.ok(Number(r.toegevoegd) > 0 && Number(r.bestanden_opgeslagen) === 1, JSON.stringify(r));
    const { readdirSync } = await import("node:fs");
    const files = readdirSync(path.join(dataDir, "media"));
    assert.equal(files.length, 1);
    const stored = readFileSync(path.join(dataDir, "media", files[0]!));
    assert.equal(isSealedFile(stored), key !== null);
    assert.equal((key ? fileOpen(key, stored) : stored).toString(), "fotobytes uit de export");
  }
});
