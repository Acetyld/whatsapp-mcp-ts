/**
 * The vault: the messages database, the media files and the WhatsApp login are encrypted with keys
 * derived from one master key, and that master key is on this machine only inside two envelopes:
 * one that only the phone can open (a Secure Enclave key in the Dion app) and one for a recovery key
 * kept in a password manager. DATA_DIR/vault.json holds the envelopes and nothing that opens them.
 *
 * No vault.json: the server works as before, nothing is encrypted.
 * mode "proef": still nothing encrypted, but the unlock is practised with the real phone on every
 *   approval, so the whole chain is proven before any data depends on it.
 * mode "actief": the data is encrypted; the server starts locked.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes, type KeyObject } from "node:crypto";
import path from "node:path";
import {
  boxOpen,
  boxSeal,
  checkMatches,
  checkValue,
  INFO,
  isSealed,
  newKeyPair,
  open,
  packSecret,
  privateFromX963,
  privateToX963,
  publicFromX963,
  publicToX963,
  seal,
  subKey,
  type Sealed,
} from "./vaultcrypto.ts";

export type VaultMode = "proef" | "actief";

type VaultFile = {
  v: 1;
  mode: VaultMode;
  created: string;
  /** The server's own reply key. Its private half is here in the clear on purpose: it has to work while locked. */
  reply: { pub: string; priv: string };
  phone: { pub: string; wrap: Sealed };
  recovery: { pub: string; wrap: Sealed };
  check: string;
  /** Messages that arrive while locked are sealed with pub; priv is sealed with a key from the master key. */
  inbox: { pub: string; priv: string };
};

export type Challenge = { cid: string; holder: "phone" | "recovery"; wrap: Sealed; eph: string };

export type VaultKeys = { db: Buffer; auth: Buffer; media: Buffer; inbox: KeyObject };

const CHALLENGE_TTL_MS = 10 * 60_000;
/** For the request the gate sends by itself after a restart: the owner may see it hours later. */
const LONG_CHALLENGE_TTL_MS = 12 * 3_600_000;
const MAX_CHALLENGES = 20;

export class VaultError extends Error {}

function valid(f: unknown): f is VaultFile {
  const v = f as VaultFile | null;
  return (
    Boolean(v) &&
    v!.v === 1 &&
    (v!.mode === "proef" || v!.mode === "actief") &&
    typeof v!.reply?.pub === "string" &&
    typeof v!.reply?.priv === "string" &&
    typeof v!.phone?.pub === "string" &&
    isSealed(v!.phone?.wrap) &&
    typeof v!.recovery?.pub === "string" &&
    isSealed(v!.recovery?.wrap) &&
    typeof v!.check === "string" &&
    typeof v!.inbox?.pub === "string" &&
    typeof v!.inbox?.priv === "string"
  );
}

export class Vault {
  readonly file: string;
  private data: VaultFile;
  private challenges = new Map<string, { eph: KeyObject; holder: "phone" | "recovery"; expires: number }>();

  private constructor(file: string, data: VaultFile) {
    this.file = file;
    this.data = data;
  }

  static path(dataDir: string): string {
    return path.join(dataDir, "vault.json");
  }

  static load(dataDir: string): Vault | null {
    const file = Vault.path(dataDir);
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, "utf8")) as unknown;
    // A vault file that cannot be read must stop the server: starting without it would look like "no vault"
    // and open (or create) the databases in the clear.
    if (!valid(data)) throw new VaultError("vault.json is damaged or from another version");
    return new Vault(file, data);
  }

  /**
   * A new vault for the phone's key and the recovery key. Returns the master key once, for the caller
   * that encrypts the existing data with it; it is not kept anywhere.
   */
  static create(dataDir: string, opts: { phonePub: string; recoveryPub: string; mode: VaultMode }): { vault: Vault; master: Buffer } {
    const file = Vault.path(dataDir);
    if (existsSync(file)) throw new VaultError("vault.json already exists");
    const phone = publicFromX963(opts.phonePub);
    const recovery = publicFromX963(opts.recoveryPub);
    const master = randomBytes(32);
    const reply = newKeyPair();
    const inbox = newKeyPair();
    const secret = packSecret(master, reply.publicKey);
    const data: VaultFile = {
      v: 1,
      mode: opts.mode,
      created: new Date().toISOString(),
      reply: { pub: publicToX963(reply.publicKey).toString("base64"), priv: privateToX963(reply.privateKey) },
      phone: { pub: opts.phonePub, wrap: seal([phone], INFO.wrapPhone, secret) },
      recovery: { pub: opts.recoveryPub, wrap: seal([recovery], INFO.wrapRecovery, secret) },
      check: checkValue(master),
      inbox: {
        pub: publicToX963(inbox.publicKey).toString("base64"),
        priv: boxSeal(subKey(master, INFO.inboxKey), INFO.inboxKey, Buffer.from(privateToX963(inbox.privateKey), "utf8")).toString("base64"),
      },
    };
    secret.fill(0);
    const vault = new Vault(file, data);
    vault.write();
    return { vault, master };
  }

  private write(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  get mode(): VaultMode {
    return this.data.mode;
  }

  setMode(mode: VaultMode): void {
    this.data.mode = mode;
    this.write();
  }

  get phonePub(): string {
    return this.data.phone.pub;
  }

  get recoveryPub(): string {
    return this.data.recovery.pub;
  }

  /** The public key that seals messages arriving while locked. */
  get inboxPublic(): KeyObject {
    return publicFromX963(this.data.inbox.pub);
  }

  /**
   * What the key holder needs to answer: its own envelope and a key made for this one request.
   * None of it is secret. A request is good for ten minutes and for one answer.
   */
  challenge(holder: "phone" | "recovery" = "phone", nowMs = Date.now(), long = false): Challenge {
    for (const [id, c] of this.challenges) if (c.expires <= nowMs) this.challenges.delete(id);
    // Each one holds a private key in memory: drop the oldest instead of growing without end.
    while (this.challenges.size >= MAX_CHALLENGES) this.challenges.delete(this.challenges.keys().next().value!);
    const cid = randomBytes(16).toString("hex");
    const eph = newKeyPair();
    this.challenges.set(cid, { eph: eph.privateKey, holder, expires: nowMs + (long ? LONG_CHALLENGE_TTL_MS : CHALLENGE_TTL_MS) });
    return { cid, holder, wrap: this.data[holder].wrap, eph: publicToX963(eph.publicKey).toString("base64") };
  }

  /**
   * The answer to a challenge. Returns the master key when it is the right one; the caller derives what
   * it needs and wipes it. A challenge is used up by its first answer, right or wrong.
   */
  accept(cid: string, reply: unknown, nowMs = Date.now()): Buffer {
    const c = this.challenges.get(String(cid));
    this.challenges.delete(String(cid));
    if (!c || c.expires <= nowMs) throw new VaultError("deze ontgrendelvraag is onbekend of verlopen");
    if (!isSealed(reply)) throw new VaultError("het antwoord heeft de verkeerde vorm");
    let master: Buffer;
    try {
      master = open([privateFromX963(this.data.reply.priv), c.eph], INFO.reply(String(cid)), reply);
    } catch {
      throw new VaultError("het antwoord kon niet worden geopend");
    }
    if (master.length !== 32 || !checkMatches(master, this.data.check)) {
      master.fill(0);
      throw new VaultError("het antwoord bevat niet de juiste sleutel");
    }
    return master;
  }

  /** The working keys. The caller wipes the master key afterwards and these when it locks. */
  keys(master: Buffer): VaultKeys {
    if (!checkMatches(master, this.data.check)) throw new VaultError("verkeerde sleutel");
    const inboxPriv = boxOpen(subKey(master, INFO.inboxKey), INFO.inboxKey, Buffer.from(this.data.inbox.priv, "base64"));
    return {
      db: subKey(master, INFO.db),
      auth: subKey(master, INFO.auth),
      media: subKey(master, INFO.media),
      inbox: privateFromX963(inboxPriv.toString("utf8")),
    };
  }
}

export function wipe(...keys: (Buffer | null | undefined)[]): void {
  for (const k of keys) k?.fill(0);
}
