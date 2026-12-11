/**
 * Setting up and looking after the vault, by hand. Run inside the container:
 *   node src/vault-cli.ts status
 *   node src/vault-cli.ts new-recovery-key      prints {"publiek","geheim"}: pipe it straight into the password manager
 *   node src/vault-cli.ts init --phone <key> --phone-sig <sig> --device-keys <key[,key]> --recovery <key>
 *       makes vault.json in practice mode. Nothing is encrypted yet; restart the server to load it.
 *   node src/vault-cli.ts activate              practice -> active: encrypts everything      (recovery key on stdin)
 *   node src/vault-cli.ts unlock                opens the vault for its window (break-glass)  (recovery key on stdin)
 *   node src/vault-cli.ts deactivate            active -> practice: decrypts everything       (recovery key on stdin)
 *   node src/vault-cli.ts lock
 * The recovery key is read from stdin, never from an argument, and is not written anywhere. The
 * commands that need it talk to the running server on this machine; the key itself stays in this process.
 */
import { verify } from "node:crypto";
import http from "node:http";
import { Vault } from "./vault.ts";
import { answerChallenge, INFO, newKeyPair, privateFromX963, privateToX963, publicFromX963, publicToX963, type Sealed } from "./vaultcrypto.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** A request to the server in this container. The Host header is the name the server answers to. */
export function localCall(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const host = (process.env.WA_MCP_HOSTS ?? "").split(",")[0]?.trim() || "127.0.0.1";
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: Number(process.env.PORT ?? 47830), method, path, headers: { host, ...(process.env.WA_MCP_TOKEN ? { authorization: `Bearer ${process.env.WA_MCP_TOKEN}` } : {}), ...(data ? { "content-type": "application/json", "content-length": data.length } : {}) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
          } catch {
            reject(new Error(`de server gaf geen JSON (${res.statusCode})`));
          }
        });
      },
    );
    req.on("error", (err) => reject(new Error(`de server op deze machine is niet bereikbaar: ${err.message}`)));
    req.setTimeout(10 * 60_000, () => req.destroy(new Error("time-out")));
    req.end(data);
  });
}

/** The phone vouches for its vault key with the device key the gate already trusts. */
export function phoneKeySigned(phonePub: string, signature: string, deviceKeys: string[]): boolean {
  const data = Buffer.from(INFO.phoneKey(phonePub), "utf8");
  const sig = Buffer.from(signature, "base64");
  if (!sig.length) return false;
  for (const k of deviceKeys) {
    try {
      if (verify("sha256", data, publicFromX963(k), sig)) return true;
    } catch {
      /* not a key, or not its signature */
    }
  }
  return false;
}

async function stdinText(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("geef de herstelsleutel op stdin (pipe hem vanuit de wachtwoordmanager), niet getypt of als argument");
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  // Either the bare key or the JSON that new-recovery-key printed.
  if (text.startsWith("{")) return String((JSON.parse(text) as { geheim?: string }).geheim ?? "");
  return text;
}

async function withRecoveryKey(action: "unlock" | "activate" | "deactivate"): Promise<void> {
  const key = privateFromX963(await stdinText());
  const ch = (await localCall("POST", "/vault/challenge", { holder: "recovery" })) as unknown as { cid: string; wrap: Sealed; eph: string; error?: string };
  if (!ch.cid) throw new Error(String(ch.error ?? "de server gaf geen ontgrendelvraag"));
  let reply: Sealed;
  try {
    reply = answerChallenge(key, INFO.wrapRecovery, ch);
  } catch {
    throw new Error("dit is niet de juiste herstelsleutel voor deze kluis: niets gewijzigd");
  }
  const r = await localCall("POST", `/vault/${action}`, { cid: ch.cid, reply });
  console.log(JSON.stringify(r));
  if (r.ok === false) process.exit(1);
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const dataDir = process.env.DATA_DIR ?? "/data";
  switch (cmd) {
    case "status":
      console.log(JSON.stringify(await localCall("GET", "/vault/status")));
      return;
    case "lock":
      console.log(JSON.stringify(await localCall("POST", "/vault/lock")));
      return;
    case "new-recovery-key": {
      const k = newKeyPair();
      console.log(JSON.stringify({ publiek: publicToX963(k.publicKey).toString("base64"), geheim: privateToX963(k.privateKey) }));
      return;
    }
    case "init": {
      const phone = arg("phone");
      const sig = arg("phone-sig");
      const recovery = arg("recovery");
      const deviceKeys = (arg("device-keys") ?? process.env.GATE_DEVICE_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!phone || !sig || !recovery || !deviceKeys.length) {
        throw new Error("gebruik: init --phone <kluissleutel> --phone-sig <handtekening> --device-keys <toestelsleutel[,..]> --recovery <publieke herstelsleutel>");
      }
      if (!phoneKeySigned(phone, sig, deviceKeys)) {
        throw new Error("de kluissleutel is niet ondertekend door een bekende toestelsleutel: niets aangemaakt");
      }
      publicFromX963(recovery);
      const { vault, master } = Vault.create(dataDir, { phonePub: phone, recoveryPub: recovery, mode: "proef" });
      master.fill(0);
      console.log(JSON.stringify({ ok: true, mode: vault.mode, bestand: vault.file, volgende: "herstart de server; daarna telt elke goedkeuring als proef" }));
      return;
    }
    case "unlock":
    case "activate":
    case "deactivate":
      await withRecoveryKey(cmd);
      return;
    default:
      throw new Error("gebruik: status | new-recovery-key | init | activate | unlock | deactivate | lock");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
