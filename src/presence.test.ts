import assert from "node:assert/strict";
import { test } from "node:test";
import { Writable } from "node:stream";
import pino from "pino";
import makeWASocket, { initAuthCreds } from "baileys";

/**
 * Baileys #2553: a partial creds.update (no `me`) made Baileys send a bare <presence/>, which marks the
 * account online and stops notifications on the phone. scripts/patch-baileys.mjs fixes it at install.
 * Baileys logs "updated pushName" right before it sends that presence, so the log shows whether it would.
 */
function socketWithLog(name: string) {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  const logger = pino({ level: "debug" }, stream);
  const creds = initAuthCreds();
  creds.me = { id: "31600000000:1@s.whatsapp.net", name };
  const sock = makeWASocket({
    auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
    logger,
    autoConnect: false,
    markOnlineOnConnect: false,
  });
  const announced = () => lines.filter((l) => l.includes("updated pushName")).length;
  return { sock, announced };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test("#2553: a partial creds.update does not announce presence", async () => {
  const { sock, announced } = socketWithLog("Dion");
  sock.ev.emit("creds.update", { lastAccountSyncTimestamp: Date.now() });
  sock.ev.emit("creds.update", { nextPreKeyId: 5 });
  await settle();
  assert.equal(announced(), 0);
  await sock.disconnect().catch(() => {});
});

test("#2553: an unchanged push name does not announce presence", async () => {
  const { sock, announced } = socketWithLog("Dion");
  sock.ev.emit("creds.update", { me: { id: "31600000000:1@s.whatsapp.net", name: "Dion" } });
  await settle();
  assert.equal(announced(), 0);
  await sock.disconnect().catch(() => {});
});

test("#2553: a new push name is still announced", async () => {
  const { sock, announced } = socketWithLog("Oud");
  sock.ev.emit("creds.update", { me: { id: "31600000000:1@s.whatsapp.net", name: "Nieuw" } });
  await settle();
  assert.equal(announced(), 1);
  await sock.disconnect().catch(() => {});
});
