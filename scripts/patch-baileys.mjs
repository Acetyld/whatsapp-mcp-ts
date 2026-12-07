// Patches Baileys after install: https://github.com/WhiskeySockets/Baileys/issues/2553
// Socket/socket.js announces the push name on every creds.update. A partial update (no `me`, sent on
// ordinary key churn, so on almost every incoming message) passes the comparison and sends a bare
// <presence/>, which WhatsApp reads as "available": the account shows online and the phone stops
// getting notifications. Same one-line guard as the unmerged upstream PR #2789.
// Fails the install when the code is not recognised, so a Baileys update cannot silently drop the fix.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
let file;
try {
  file = path.join(path.dirname(require.resolve("baileys/package.json")), "lib/Socket/socket.js");
} catch {
  console.log("patch-baileys: baileys not installed, skipped");
  process.exit(0);
}
const src = readFileSync(file, "utf8");
const BUG = "if (creds.me?.name !== name) {";
const FIX = "if (typeof name === 'string' && name.length > 0 && creds.me?.name !== name) { /* patched: Baileys #2553 */";
if (src.includes(FIX)) {
  console.log("patch-baileys: #2553 already patched");
} else if (src.split(BUG).length === 2) {
  writeFileSync(file, src.replace(BUG, FIX));
  console.log("patch-baileys: #2553 patched");
} else {
  console.error("patch-baileys: Socket/socket.js changed, #2553 patch not applied. Check whether upstream fixed it.");
  process.exit(1);
}
