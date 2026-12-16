// Proves that the Dion app's Swift code and this server speak the same vault protocol, on the Mac:
// compiles the app's VaultCrypto.swift with a small checker, lets it open the vectors' envelopes and
// answer their challenges, and opens those answers here the way the server does.
//   node scripts/vault-interop.mjs            (DION_IOS=<path to the dion repo's ios folder>)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answerChallenge, INFO, open, privateFromX963 } from "../src/vaultcrypto.ts";

const ios = process.env.DION_IOS ?? path.join(os.homedir(), "Projects/dion/dion/ios");
const vectorsFile = fileURLToPath(new URL("../src/vault-vectors.json", import.meta.url));
const vectors = JSON.parse(readFileSync(vectorsFile, "utf8"));
const tmp = mkdtempSync(path.join(os.tmpdir(), "vault-interop-"));
try {
  const bin = path.join(tmp, "check");
  execFileSync("swiftc", ["-O", path.join(ios, "../DionKit/Sources/Core/VaultCrypto.swift"), path.join(ios, "Tools/VaultInterop/main.swift"), "-o", bin], { stdio: "inherit" });
  const answers = JSON.parse(execFileSync(bin, [vectorsFile], { encoding: "utf8" }));
  for (const v of vectors) {
    const keys = [privateFromX963(v.replyPrivate), privateFromX963(v.ephPrivate)];
    // Swift's answer opens here, to the same master key.
    assert.equal(open(keys, INFO.reply(v.challenge.cid), answers[v.name]).toString("base64"), v.master, `${v.name}: Swift's answer`);
    // And not for another request.
    assert.throws(() => open(keys, INFO.reply("0".repeat(32)), answers[v.name]));
    // The same vector through this side, as a control.
    const own = answerChallenge(privateFromX963(v.phonePrivate), INFO.wrapPhone, v.challenge);
    assert.equal(open(keys, INFO.reply(v.challenge.cid), own).toString("base64"), v.master);
  }
  console.log(`vault interop: ${vectors.length} vectors, Swift and Node agree in both directions`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
