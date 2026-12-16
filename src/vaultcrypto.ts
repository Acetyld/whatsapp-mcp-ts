/**
 * The cryptography of the vault (dion-vault v1). The Dion app implements the same in Swift
 * (DionKit/Sources/Core/VaultCrypto.swift in the dion repo): keep the two in step, src/vault-vectors.json
 * holds vectors both sides check.
 *
 * - Keys are P-256. A public key travels as its x963 form (0x04 || X || Y, 65 bytes), base64.
 * - seal(recipients, info, plain): a fresh key pair e; Z = ECDH(e, R1) || ECDH(e, R2) ... (the 32-byte
 *   x coordinates); key = HKDF-SHA256(ikm Z, salt x963(e), info, 32 bytes); AES-256-GCM with a random
 *   12-byte nonce and the info as associated data. Opening needs the private key of every recipient.
 * - The master key (32 random bytes) never touches the disk in the clear. Everything else is derived
 *   from it with HKDF and a label.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";

export const INFO = {
  wrapPhone: "dion-vault:v1:wrap:phone",
  wrapRecovery: "dion-vault:v1:wrap:recovery",
  reply: (cid: string) => `dion-vault:v1:reply:${cid}`,
  inbox: "dion-vault:v1:inbox",
  inboxKey: "dion-vault:v1:inbox-key",
  db: "dion-vault:v1:db",
  auth: "dion-vault:v1:auth",
  media: "dion-vault:v1:media",
  check: "dion-vault:v1:check",
  /** What the phone signs with its device key to vouch for its vault key. */
  phoneKey: (pubB64: string) => `dion-vault-key:v1\n${pubB64}`,
} as const;

export type Sealed = { epk: string; n: string; ct: string };
export type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };

const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");
const unb64 = (s: string): Buffer => Buffer.from(String(s), "base64");

export function newKeyPair(): KeyPair {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" });
}

/** x963 (uncompressed point), the form CryptoKit calls x963Representation. */
export function publicToX963(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
}

export function publicFromX963(raw: Uint8Array | string): KeyObject {
  const buf = typeof raw === "string" ? unb64(raw) : Buffer.from(raw);
  if (buf.length !== 65 || buf[0] !== 4) throw new Error("not a P-256 x963 public key");
  return createPublicKey({
    key: { kty: "EC", crv: "P-256", x: buf.subarray(1, 33).toString("base64url"), y: buf.subarray(33).toString("base64url") },
    format: "jwk",
  });
}

/** The private scalar with its public point, as one base64 string (x963: 0x04 || X || Y || D, 97 bytes). */
export function privateToX963(key: KeyObject): string {
  const jwk = key.export({ format: "jwk" });
  return b64(
    Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url"), Buffer.from(jwk.d!, "base64url")]),
  );
}

export function privateFromX963(raw: string): KeyObject {
  const buf = unb64(raw);
  if (buf.length !== 97 || buf[0] !== 4) throw new Error("not a P-256 x963 private key");
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: buf.subarray(1, 33).toString("base64url"),
      y: buf.subarray(33, 65).toString("base64url"),
      d: buf.subarray(65).toString("base64url"),
    },
    format: "jwk",
  });
}

function deriveKey(z: Buffer, epk: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", z, epk, Buffer.from(info, "utf8"), 32));
}

function gcmSeal(key: Buffer, info: string, plain: Uint8Array): { n: Buffer; ct: Buffer } {
  const n = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, n);
  c.setAAD(Buffer.from(info, "utf8"));
  const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return { n, ct };
}

function gcmOpen(key: Buffer, info: string, n: Buffer, ct: Buffer): Buffer {
  if (n.length !== 12 || ct.length < 16) throw new Error("sealed data is malformed");
  const d = createDecipheriv("aes-256-gcm", key, n);
  d.setAAD(Buffer.from(info, "utf8"));
  d.setAuthTag(ct.subarray(ct.length - 16));
  return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
}

/** Seal for one or more recipients: all of their private keys are needed to open it. */
export function seal(recipients: KeyObject[], info: string, plain: Uint8Array): Sealed {
  if (recipients.length === 0) throw new Error("seal needs a recipient");
  const e = newKeyPair();
  const epk = publicToX963(e.publicKey);
  const z = Buffer.concat(recipients.map((r) => diffieHellman({ privateKey: e.privateKey, publicKey: r })));
  const key = deriveKey(z, epk, info);
  z.fill(0);
  const { n, ct } = gcmSeal(key, info, plain);
  key.fill(0);
  return { epk: b64(epk), n: b64(n), ct: b64(ct) };
}

/** Open what seal made. `privates` in the same order as the recipients. Throws when anything is off. */
export function open(privates: KeyObject[], info: string, sealed: Sealed): Buffer {
  const epkRaw = unb64(sealed.epk);
  const epk = publicFromX963(epkRaw);
  const z = Buffer.concat(privates.map((p) => diffieHellman({ privateKey: p, publicKey: epk })));
  const key = deriveKey(z, epkRaw, info);
  z.fill(0);
  try {
    return gcmOpen(key, info, unb64(sealed.n), unb64(sealed.ct));
  } finally {
    key.fill(0);
  }
}

export function isSealed(v: unknown): v is Sealed {
  const s = v as Sealed | null;
  return Boolean(s) && typeof s!.epk === "string" && typeof s!.n === "string" && typeof s!.ct === "string";
}

/** A 32-byte key for one purpose, derived from the master key. */
export function subKey(master: Buffer, label: string): Buffer {
  if (master.length !== 32) throw new Error("the master key must be 32 bytes");
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), Buffer.from(label, "utf8"), 32));
}

/** Lets the server tell a right master key from a wrong one without storing it. */
export function checkValue(master: Buffer): string {
  return b64(createHmac("sha256", subKey(master, INFO.check)).update("dion-vault-check").digest());
}

export function checkMatches(master: Buffer, expected: string): boolean {
  const a = unb64(checkValue(master));
  const b = unb64(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Symmetric seal with a derived key (media files, the inbox's private key). */
export function boxSeal(key: Buffer, info: string, plain: Uint8Array): Buffer {
  const { n, ct } = gcmSeal(key, info, plain);
  return Buffer.concat([n, ct]);
}

export function boxOpen(key: Buffer, info: string, box: Uint8Array): Buffer {
  const buf = Buffer.from(box);
  return gcmOpen(key, info, buf.subarray(0, 12), buf.subarray(12));
}

/** What the phone envelope and the recovery envelope hold: the master key and the server's reply key. */
export function packSecret(master: Buffer, replyPub: KeyObject): Buffer {
  return Buffer.concat([master, publicToX963(replyPub)]);
}

export function unpackSecret(buf: Buffer): { master: Buffer; replyPub: KeyObject } {
  if (buf.length !== 32 + 65) throw new Error("the envelope holds something else");
  return { master: Buffer.from(buf.subarray(0, 32)), replyPub: publicFromX963(buf.subarray(32)) };
}

/**
 * What the phone does on "Goedkeuren" (the app does this in Swift; here for the recovery key, the
 * tests and the vectors): open its envelope, then seal the master key for the server. The reply key
 * comes out of the envelope itself, so whoever carries the request cannot swap in a key of their own;
 * the per-request key makes an old reply useless.
 */
export function answerChallenge(
  holderPrivate: KeyObject,
  wrapInfo: string,
  challenge: { cid: string; wrap: Sealed; eph: string },
): Sealed {
  const { master, replyPub } = unpackSecret(open([holderPrivate], wrapInfo, challenge.wrap));
  try {
    return seal([replyPub, publicFromX963(challenge.eph)], INFO.reply(challenge.cid), master);
  } finally {
    master.fill(0);
  }
}

const FILE_MAGIC = Buffer.from("DVF1");
const FILE_INFO = "dion-vault:v1:file";

/** A stored file (photo, voice message, a file waiting to be sent). Without a key it stays as it is. */
export function fileSeal(key: Buffer | null | undefined, plain: Uint8Array): Buffer {
  if (!key) return Buffer.from(plain);
  return Buffer.concat([FILE_MAGIC, boxSeal(key, FILE_INFO, plain)]);
}

/** Reads what fileSeal wrote. A file from before the vault (no marker) is returned as it is. */
export function fileOpen(key: Buffer | null | undefined, stored: Uint8Array): Buffer {
  const buf = Buffer.from(stored);
  if (buf.length < 4 || !buf.subarray(0, 4).equals(FILE_MAGIC)) return buf;
  if (!key) throw new Error("dit bestand is versleuteld en de kluis is dicht");
  return boxOpen(key, FILE_INFO, buf.subarray(4));
}

export function isSealedFile(stored: Uint8Array): boolean {
  return stored.length >= 4 && Buffer.from(stored.subarray(0, 4)).equals(FILE_MAGIC);
}
