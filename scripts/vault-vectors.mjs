// Writes src/vault-vectors.json: fixed examples of the vault's envelope and reply, for the Dion app's
// Swift implementation to check itself against. The keys in it are made for this file and guard nothing.
//   node scripts/vault-vectors.mjs
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { INFO, newKeyPair, packSecret, privateToX963, publicToX963, seal } from "../src/vaultcrypto.ts";

const vectors = ["a", "b", "c"].map((name) => {
  const phone = newKeyPair();
  const reply = newKeyPair();
  const eph = newKeyPair();
  const master = randomBytes(32);
  return {
    name,
    note: "test keys, made for this file",
    phonePrivate: privateToX963(phone.privateKey),
    replyPrivate: privateToX963(reply.privateKey),
    ephPrivate: privateToX963(eph.privateKey),
    master: master.toString("base64"),
    challenge: {
      cid: randomBytes(16).toString("hex"),
      eph: publicToX963(eph.publicKey).toString("base64"),
      wrap: seal([phone.publicKey], INFO.wrapPhone, packSecret(master, reply.publicKey)),
    },
  };
});
writeFileSync(new URL("../src/vault-vectors.json", import.meta.url), `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`${vectors.length} vectors written`);
