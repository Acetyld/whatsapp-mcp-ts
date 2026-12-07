import assert from "node:assert/strict";
import { test } from "node:test";
import { hostAllowed, tokenMatches } from "./http.ts";
import { isSendableJid } from "./wa.ts";

test("bearer token", () => {
  const t = "a".repeat(64);
  assert.equal(tokenMatches(`Bearer ${t}`, t), true);
  assert.equal(tokenMatches(`bearer ${t}`, t), true);
  assert.equal(tokenMatches(`Bearer ${t}x`, t), false);
  assert.equal(tokenMatches(t, t), false);
  assert.equal(tokenMatches(undefined, t), false);
  assert.equal(tokenMatches("Bearer ", t), false);
});

test("host allowlist", () => {
  assert.equal(hostAllowed("whatsapp:47830", ["whatsapp"]), true);
  assert.equal(hostAllowed("evil.example", ["whatsapp"]), false);
  assert.equal(hostAllowed(undefined, ["whatsapp"]), false);
  assert.equal(hostAllowed("anything", []), true);
});

test("sendable recipients", () => {
  assert.equal(isSendableJid("31612345678@s.whatsapp.net"), true);
  assert.equal(isSendableJid("123456789012345@lid"), true);
  assert.equal(isSendableJid("120363012345678901@g.us"), true);
  assert.equal(isSendableJid("31612345678-1600000000@g.us"), true);
  assert.equal(isSendableJid("status@broadcast"), false);
  assert.equal(isSendableJid("x@y"), false);
  assert.equal(isSendableJid("123@newsletter"), false);
  assert.equal(isSendableJid("31612345678:5@s.whatsapp.net"), false);
});
