import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { WAMessage } from "baileys";
import { openMemoryDb } from "./db.ts";
import { makeLogger } from "./log.ts";
import { cleanMime, extFor, MediaStore, transcribeEndpoint } from "./media.ts";
import { parseMessage, type ParsedMessage } from "./parse.ts";
import { Queries } from "./queries.ts";
import { Store } from "./store.ts";
import { DOC_MSG, IMAGE_MSG, testConfig, VOICE_MSG } from "./test-helpers.ts";

type Call = { url: string; headers: Record<string, string>; form: FormData };

function setup(over: Parameters<typeof testConfig>[0] = {}, opts: { download?: (m: WAMessage) => Promise<Buffer>; stt?: (c: Call) => Response } = {}) {
  const cfg = testConfig(over);
  const store = new Store(openMemoryDb());
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call = { url, headers: (init.headers ?? {}) as Record<string, string>, form: init.body as FormData };
    calls.push(call);
    return opts.stt ? opts.stt(call) : Response.json({ text: "  hoi, ik ben er zo  " });
  }) as unknown as typeof fetch;
  const media = new MediaStore(cfg, store, makeLogger("silent"), {
    download: opts.download ?? (async () => Buffer.from("BYTES")),
    fetchImpl,
  });
  const arrive = async (m: WAMessage) => {
    const p = parseMessage(m) as ParsedMessage;
    assert.equal(p.type, "message");
    assert.equal(store.saveMessage(p, m), true);
    media.handle(p, m);
    await media.idle();
    return p;
  };
  return { cfg, store, media, calls, arrive, q: new Queries(store) };
}

test("helpers: extensions, mime and endpoint", () => {
  assert.equal(extFor("audio/ogg; codecs=opus", "voice"), "ogg");
  assert.equal(extFor("image/webp", "image"), "webp");
  assert.equal(extFor(null, "image"), "jpg");
  assert.equal(cleanMime("audio/ogg; codecs=opus", "voice"), "audio/ogg");
  assert.equal(cleanMime(undefined, "image"), "image/jpeg");
  assert.equal(transcribeEndpoint("http://x/v1"), "http://x/v1/audio/transcriptions");
  assert.equal(transcribeEndpoint("http://x/v1/audio/transcriptions"), "http://x/v1/audio/transcriptions");
});

test("a photo is downloaded and stored with private permissions", async () => {
  const { media, arrive, cfg } = setup();
  await arrive(IMAGE_MSG("IMG1"));
  const row = media.getRow("IMG1", 0)!;
  assert.equal(row.bytes, 5);
  assert.equal(row.tr_state, null);
  const file = path.join(cfg.dataDir, "media", row.file);
  assert.equal(readFileSync(file, "utf8"), "BYTES");
  assert.equal(statSync(file).mode & 0o077, 0);
  const r = media.read("IMG1");
  assert.equal(r.kind, "image");
  assert.equal(r.bytes.toString(), "BYTES");
});

test("a photo over the size limit is skipped, before and after downloading", async () => {
  let downloads = 0;
  const { media, arrive } = setup({ mediaImageMaxBytes: 1000 }, { download: async () => (downloads++, Buffer.alloc(2000)) });
  await arrive(IMAGE_MSG("BIG1", { fileLength: 5000 as any }));
  assert.equal(downloads, 0, "declared size is checked first");
  await arrive(IMAGE_MSG("BIG2", { fileLength: 10 as any }));
  assert.equal(downloads, 1);
  assert.equal(media.getRow("BIG2", 0), null, "real size is checked too");
});

test("a failed download leaves the message and stores nothing", async () => {
  const { media, arrive, store } = setup({}, { download: async () => Promise.reject(new Error("410 gone")) });
  await arrive(IMAGE_MSG("GONE1"));
  assert.equal(media.getRow("GONE1", 0), null);
  assert.ok(store.getMessageRow("GONE1"));
  assert.throws(() => media.read("GONE1"), /geen bestand bewaard/);
});

test("text, stickers and videos are not downloaded", async () => {
  let downloads = 0;
  const { arrive } = setup({}, { download: async () => (downloads++, Buffer.from("x")) });
  const { msg, PN } = await import("./test-helpers.ts");
  await arrive(msg({ id: "T1", chat: PN, message: { conversation: "hoi" } }));
  await arrive(msg({ id: "S1", chat: PN, message: { stickerMessage: { mimetype: "image/webp" } } }));
  assert.equal(downloads, 0);
});

test("media off: nothing is downloaded", async () => {
  let downloads = 0;
  const { media, arrive } = setup({ mediaEnabled: false }, { download: async () => (downloads++, Buffer.from("x")) });
  await arrive(IMAGE_MSG("OFF1"));
  assert.equal(downloads, 0);
  assert.equal(media.getRow("OFF1", 0), null);
});

test("a voice message is transcribed; the words land in the text and in search", async () => {
  const { media, arrive, calls, q, store } = setup({ transcribeUrl: "http://stt.test/v1", transcribeToken: "sekrit" });
  await arrive(VOICE_MSG("V1"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://stt.test/v1/audio/transcriptions");
  assert.equal(calls[0]!.headers.authorization, "Bearer sekrit");
  assert.equal(calls[0]!.form.get("model"), "whisper-large-v3-turbo");
  assert.equal(calls[0]!.form.get("language"), "nl");
  assert.equal((calls[0]!.form.get("file") as File).name, "voice.ogg");
  assert.equal(media.getRow("V1", 0)!.tr_state, "klaar");
  assert.equal(store.getMessageRow("V1")!.text, "hoi, ik ben er zo");

  const found = q.search("ben er zo", {});
  assert.equal(found.berichten[0]!.id, "V1");
  const out = q.messages("31612345678@s.whatsapp.net", {}).berichten[0]!;
  assert.equal(out.soort, "voice");
  assert.equal(out.tekst, "hoi, ik ben er zo");
  assert.equal(out.getranscribeerd, true);
  assert.deepEqual(out.media, { bytes: 5, soort: "audio/ogg", transcriptie: "klaar" });
});

test("no language hint and no token when they are not configured", async () => {
  const { arrive, calls } = setup({ transcribeUrl: "http://stt.test/v1", transcribeLanguage: "" });
  await arrive(VOICE_MSG("V2"));
  assert.equal(calls[0]!.form.get("language"), null);
  assert.equal(calls[0]!.headers.authorization, undefined);
});

test("your own voice messages are transcribed too (stored apart from the other side's ids)", async () => {
  const { media, arrive, store } = setup({ transcribeUrl: "http://stt.test/v1" });
  await arrive(VOICE_MSG("V3", {}, { fromMe: true }));
  const row = media.getRow("V3", 1)!;
  assert.match(row.file, /-me\.ogg$/);
  assert.equal(store.getMessageRow("V3")!.text, "hoi, ik ben er zo");
});

test("an unavailable service marks it failed; retryPending succeeds later; attempts are capped", async () => {
  let ok = false;
  const { media, arrive, store } = setup(
    { transcribeUrl: "http://stt.test/v1" },
    { stt: () => (ok ? Response.json({ text: "later gelukt" }) : new Response("nope", { status: 503 })) },
  );
  await arrive(VOICE_MSG("V4"));
  let row = media.getRow("V4", 0)!;
  assert.equal(row.tr_state, "mislukt");
  assert.equal(row.tr_error, "HTTP 503");
  assert.equal(row.tr_attempts, 1);
  assert.equal(store.getMessageRow("V4")!.text, null);

  ok = true;
  media.retryPending();
  await media.idle();
  row = media.getRow("V4", 0)!;
  assert.equal(row.tr_state, "klaar");
  assert.equal(store.getMessageRow("V4")!.text, "later gelukt");

  // Capped: after 5 failed attempts it is left alone.
  ok = false;
  await arrive(VOICE_MSG("V5"));
  for (let i = 0; i < 6; i++) {
    media.retryPending();
    await media.idle();
  }
  assert.equal(media.getRow("V5", 0)!.tr_attempts, 5);
});

test("a network error or a timeout is reported without leaking details", async () => {
  const { media, arrive } = setup({ transcribeUrl: "http://stt.test/v1" }, { stt: () => { throw new TypeError("fetch failed: secret-host"); } });
  await arrive(VOICE_MSG("V6"));
  const row = media.getRow("V6", 0)!;
  assert.equal(row.tr_state, "mislukt");
  assert.equal(row.tr_error, "niet bereikbaar");
});

test("a reply without text is a failure; silence is 'leeg' and leaves the text empty", async () => {
  const bad = setup({ transcribeUrl: "http://stt.test/v1" }, { stt: () => Response.json({ iets: 1 }) });
  await bad.arrive(VOICE_MSG("V7"));
  assert.equal(bad.media.getRow("V7", 0)!.tr_error, "onverwacht antwoord");

  const quiet = setup({ transcribeUrl: "http://stt.test/v1" }, { stt: () => Response.json({ text: "  " }) });
  await quiet.arrive(VOICE_MSG("V8"));
  assert.equal(quiet.media.getRow("V8", 0)!.tr_state, "leeg");
  assert.equal(quiet.store.getMessageRow("V8")!.text, null);
});

test("without an endpoint the file is kept and marked 'uit'; setting one later picks it up", async () => {
  const first = setup();
  await first.arrive(VOICE_MSG("V9"));
  assert.equal(first.media.getRow("V9", 0)!.tr_state, "uit");
  assert.equal(first.calls.length, 0);

  // Same data, now with an endpoint (a new process after a config change).
  const calls: string[] = [];
  const later = new MediaStore({ ...first.cfg, transcribeUrl: "http://stt.test/v1" }, first.store, makeLogger("silent"), {
    fetchImpl: (async (url: string) => (calls.push(url), Response.json({ text: "nu wel" }))) as unknown as typeof fetch,
  });
  later.retryPending();
  await later.idle();
  assert.equal(first.store.getMessageRow("V9")!.text, "nu wel");
  assert.equal(calls.length, 1);
});

test("a long voice message is stored but not transcribed", async () => {
  const { media, arrive, calls } = setup({ transcribeUrl: "http://stt.test/v1", transcribeMaxSeconds: 60 });
  await arrive(VOICE_MSG("V10", { seconds: 61 }));
  assert.equal(calls.length, 0);
  assert.equal(media.getRow("V10", 0)!.tr_state, "te_lang");
});

test("deleting a message for everyone removes its file", async () => {
  const { media, arrive, cfg, store } = setup();
  await arrive(IMAGE_MSG("DEL1"));
  const file = path.join(cfg.dataDir, "media", media.getRow("DEL1", 0)!.file);
  assert.ok(existsSync(file));
  store.applyRevoke("DEL1", 1);
  media.remove("DEL1");
  assert.equal(existsSync(file), false);
  assert.equal(media.getRow("DEL1", 0), null);
  assert.throws(() => media.read("DEL1"), /verwijderd/);
});

test("prune removes old files, files of vanished messages and old stray files, and keeps the transcription", async () => {
  const { media, arrive, cfg, store } = setup({ transcribeUrl: "http://stt.test/v1" });
  await arrive(IMAGE_MSG("NEW1"));
  await arrive(VOICE_MSG("OLD1"));
  await arrive(IMAGE_MSG("GHOST1"));
  const dir = path.join(cfg.dataDir, "media");
  // Make OLD1 eight days old.
  store.db.prepare("UPDATE media SET created_at = created_at - ? WHERE message_id = 'OLD1'").run(8 * 86400);
  // The message of GHOST1 disappears (chat deleted).
  store.db.prepare("DELETE FROM messages WHERE id = 'GHOST1'").run();
  // A stray file nobody knows, old and young.
  writeFileSync(path.join(dir, "stray-old.jpg"), "x");
  writeFileSync(path.join(dir, "stray-new.jpg"), "x");
  const old = Date.now() / 1000 - 7200;
  utimesSync(path.join(dir, "stray-old.jpg"), old, old);

  const r = media.prune();
  assert.equal(r.files, 3);
  assert.ok(media.getRow("NEW1", 0));
  assert.equal(media.getRow("OLD1", 0), null);
  assert.equal(media.getRow("GHOST1", 0), null);
  assert.deepEqual(readdirSync(dir).sort(), [media.getRow("NEW1", 0)!.file, "stray-new.jpg"].sort());
  assert.equal(store.getMessageRow("OLD1")!.text, "hoi, ik ben er zo", "the transcription outlives the file");
  assert.throws(() => media.read("OLD1"), /transcriptie staat in de tekst/);
});

test("read() refuses what is not a photo or voice message", async () => {
  const { media, store } = setup();
  const { msg, PN } = await import("./test-helpers.ts");
  const m = msg({ id: "TXT1", chat: PN, message: { conversation: "hoi" } });
  store.saveMessage(parseMessage(m) as ParsedMessage, m);
  assert.throws(() => media.read("TXT1"), /geen foto, spraakbericht, audiobestand, video of document/);
  assert.throws(() => media.read("NOPE"), /niet gevonden/);
});

test("stats count files and transcription states", async () => {
  const { media, arrive } = setup({ transcribeUrl: "http://stt.test/v1" });
  await arrive(IMAGE_MSG("ST1"));
  await arrive(VOICE_MSG("ST2"));
  const s = media.stats();
  assert.equal(s.bestanden, 2);
  assert.equal(s.transcriptie.aan, true);
  assert.deepEqual(s.transcriptie.per_status, { klaar: 1 });
});

test("the server never sends read receipts", () => {
  // Blue ticks only come from these calls. Reading and downloading must stay silent.
  const src = path.join(import.meta.dirname, ".");
  for (const f of readdirSync(src)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
    const text = readFileSync(path.join(src, f), "utf8");
    assert.doesNotMatch(text, /readMessages\s*\(/, `${f} must not call readMessages`);
    assert.doesNotMatch(text, /sendReceipt/, `${f} must not send receipts`);
    // One exception: WhatsApp.setHandled (the tool chat_afhandelen) syncs read and archived to the
    // owner's own devices. Nowhere else, and nothing else (no delete, clear, mute or pin).
    const calls = text.match(/(chatModify|appPatch)\b.*/g) ?? [];
    assert.deepEqual(
      calls,
      f === "wa.ts"
        ? ["chatModify(step === \"read\" ? { markRead: !undo, lastMessages: range } : { archive: !undo, lastMessages: range }, jid);"]
        : [],
      `${f} must not change chats`,
    );
    const uses = text.match(/\.setHandled\(/g)?.length ?? 0;
    assert.equal(uses, f === "tools.ts" ? 1 : 0, `${f}: only chat_afhandelen may change a chat`);
  }
});

test("every voice message shows a transcription state, also without a stored file", async () => {
  const { arrive, store, q } = setup({ transcribeUrl: "http://stt.test/v1" }, { stt: () => new Response("x", { status: 503 }) });
  await arrive(VOICE_MSG("S1")); // transcription failed
  const old = VOICE_MSG("S2"); // arrived before downloads existed
  store.saveMessage(parseMessage(old) as ParsedMessage, old);
  const out = q.messages("31612345678@s.whatsapp.net", {}).berichten;
  assert.equal(out.find((m) => m.id === "S1")!.transcriptie, "mislukt");
  assert.equal(out.find((m) => m.id === "S2")!.transcriptie, "geen_bestand");
  assert.equal(out.find((m) => m.id === "S1")!.getranscribeerd, undefined);
});

test("an audio file (not push-to-talk) is stored and transcribed like a voice message", async () => {
  const { media, arrive, calls, q } = setup({ transcribeUrl: "http://stt.test/v1" });
  await arrive(VOICE_MSG("A1", { ptt: false, mimetype: "audio/mpeg" }));
  assert.equal(calls.length, 1);
  const out = q.messages("31612345678@s.whatsapp.net", {}).berichten[0]!;
  assert.equal(out.soort, "audio");
  assert.equal(out.tekst, "hoi, ik ben er zo");
  const read = media.read("A1");
  assert.equal(read.kind, "voice");
  assert.equal(read.row.file.endsWith(".mp3"), true);
});

test("a slow transcription does not hold up the next download", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { media, store } = setup(
    { transcribeUrl: "http://stt.test/v1" },
    {
      stt: () => {
        throw new Error("unused");
      },
    },
  );
  // Replace the transcriber with one that waits until released.
  (media as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async () => {
    await gate;
    return Response.json({ text: "klaar" });
  }) as unknown as typeof fetch;
  const voice = VOICE_MSG("V9");
  const pv = parseMessage(voice) as ParsedMessage;
  store.saveMessage(pv, voice);
  media.handle(pv, voice);
  const image = IMAGE_MSG("I9");
  const pi = parseMessage(image) as ParsedMessage;
  store.saveMessage(pi, image);
  media.handle(pi, image);
  // Downloads finish while the transcription still waits.
  await (media as unknown as { queue: Promise<void> }).queue;
  assert.ok(media.getRow("I9", 0));
  assert.equal(media.getRow("V9", 0)!.tr_state, "wacht");
  release();
  await media.idle();
  assert.equal(media.getRow("V9", 0)!.tr_state, "klaar");
});

const VIDEO_MSG = (id: string, over: Record<string, unknown> = {}) =>
  ({
    key: { id, remoteJid: "31612345678@s.whatsapp.net", fromMe: false },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { videoMessage: { mimetype: "video/mp4", seconds: 9, fileLength: 2000, ...over } },
  }) as unknown as WAMessage;

test("a video is stored but not transcribed, and media_ophalen gives no media for it", async () => {
  const { media, arrive, calls } = setup({ transcribeUrl: "http://stt.test/v1" });
  await arrive(VIDEO_MSG("VID1"));
  assert.equal(calls.length, 0);
  const read = media.read("VID1");
  assert.equal(read.kind, "video");
  assert.equal(read.row.tr_state, null);
  assert.equal(read.row.file.endsWith(".mp4"), true);
});

test("a document is stored on arrival with an extension from its type or name, and not transcribed", async () => {
  const { media, arrive, calls } = setup({ transcribeUrl: "http://stt.test/v1" });
  await arrive(DOC_MSG("DOC1"));
  const r = media.read("DOC1");
  assert.equal(r.kind, "document");
  assert.equal(r.row.tr_state, null);
  assert.equal(r.row.file, "DOC1.pdf");
  assert.equal(calls.length, 0);
  await arrive(DOC_MSG("DOC2", { mimetype: "application/octet-stream", fileName: "notulen.ODT" }));
  assert.equal(media.getRow("DOC2", 0)!.file, "DOC2.odt");
  await arrive(DOC_MSG("DOC3", { mimetype: null, fileName: "zonder extensie" }));
  assert.equal(media.getRow("DOC3", 0)!.file, "DOC3.bin");
  await arrive(DOC_MSG("DOC4", { mimetype: "application/x-foo", fileName: "../../etc/passwd.$h" }));
  assert.equal(media.getRow("DOC4", 0)!.file, "DOC4.bin");
});

test("a document with a caption (wrapped) is stored too", async () => {
  const { media, arrive } = setup();
  const { msg, PN } = await import("./test-helpers.ts");
  await arrive(
    msg({
      id: "DOCW",
      chat: PN,
      message: { documentWithCaptionMessage: { message: { documentMessage: { mimetype: "application/pdf", fileName: "a.pdf", caption: "zie bijlage" } } } },
    }),
  );
  assert.equal(media.read("DOCW").kind, "document");
});

test("a document over the limit is skipped; fetchNow reports it", async () => {
  const { media, arrive, store } = setup({ mediaDocumentMaxBytes: 1000 });
  await arrive(DOC_MSG("DOCB", { fileLength: 5000 as any }));
  assert.equal(media.getRow("DOCB", 0), null);
  assert.equal(await media.fetchNow("DOCB"), "te_groot");
  assert.ok(store.getMessageRow("DOCB"));
});

test("backfill leaves documents alone (they are fetched on request)", async () => {
  let downloads = 0;
  const { media, store } = setup({}, { download: async () => (downloads++, Buffer.from("x")) });
  const m = DOC_MSG("DOCOLD");
  m.messageTimestamp = Math.floor(Date.now() / 1000) - 3600;
  store.saveMessage(parseMessage(m) as ParsedMessage, m);
  assert.equal(media.backfill(), 0);
  assert.equal(await media.fetchNow("DOCOLD"), "opgeslagen");
  assert.equal(downloads, 1);
  assert.equal(await media.fetchNow("DOCOLD"), "opgeslagen");
  assert.equal(downloads, 1);
});

test("a video over the limit is skipped", async () => {
  const { media, arrive } = setup({ mediaVideoMaxBytes: 1000 });
  await arrive(VIDEO_MSG("VID2", { fileLength: 5000 }));
  assert.throws(() => media.read("VID2"), /geen bestand bewaard/);
});

test("backfill fetches stored messages that have no file yet, and transcribes voice", async () => {
  const { media, store, calls, cfg } = setup({ transcribeUrl: "http://stt.test/v1" });
  for (const m of [VOICE_MSG("OLD1"), IMAGE_MSG("OLD2"), VIDEO_MSG("OLD3")]) {
    m.messageTimestamp = Math.floor(Date.now() / 1000) - 3600;
    store.saveMessage(parseMessage(m) as ParsedMessage, m);
  }
  assert.equal(media.backfill(), 3);
  await media.idle();
  assert.equal(media.getRow("OLD1", 0)!.tr_state, "klaar");
  assert.ok(media.getRow("OLD2", 0));
  assert.ok(media.getRow("OLD3", 0));
  assert.equal(calls.length, 1);
  // Nothing left to do the second time.
  assert.equal(media.backfill(), 0);
  // Messages older than the retention period are left alone.
  const old = VOICE_MSG("OLD4");
  old.messageTimestamp = Math.floor(Date.now() / 1000) - (cfg.mediaRetentionDays + 1) * 86400;
  store.saveMessage(parseMessage(old) as ParsedMessage, old);
  assert.equal(media.backfill(), 0);
});

test("a voice message handled with transcribe false is skipped until asked, then transcribed", async () => {
  const { media, store, calls } = setup({ transcribeUrl: "http://stt.test/v1" });
  const m = VOICE_MSG("SK1");
  const p = parseMessage(m) as ParsedMessage;
  store.saveMessage(p, m);
  media.handle(p, m, { transcribe: false });
  await media.idle();
  assert.equal(calls.length, 0);
  assert.equal(media.getRow("SK1", 0)!.tr_state, "overgeslagen");
  // retryPending leaves skipped ones alone.
  media.retryPending();
  await media.idle();
  assert.equal(calls.length, 0);
  assert.equal(media.skippedVoice("31612345678@s.whatsapp.net").length, 1);
  assert.equal(media.transcribeSkipped("31612345678@s.whatsapp.net", 10), 1);
  await media.idle();
  assert.equal(media.getRow("SK1", 0)!.tr_state, "klaar");
  assert.equal(media.skippedVoice("31612345678@s.whatsapp.net").length, 0);
});

test("transcribeNow does one skipped voice message", async () => {
  const { media, store } = setup({ transcribeUrl: "http://stt.test/v1" });
  const m = VOICE_MSG("SK2");
  const p = parseMessage(m) as ParsedMessage;
  store.saveMessage(p, m);
  media.handle(p, m, { transcribe: false });
  await media.idle();
  assert.equal(media.transcribeNow("SK2", 0), "wacht");
  await media.idle();
  assert.equal(media.getRow("SK2", 0)!.tr_state, "klaar");
});
