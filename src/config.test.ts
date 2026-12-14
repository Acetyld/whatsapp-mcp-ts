import assert from "node:assert/strict";
import { test } from "node:test";
import { freeGroups, freePeople } from "./config.ts";

test("WA_FREE_PEOPLE takes numbers and phone jids", () => {
  assert.deepEqual(freePeople(undefined), []);
  assert.deepEqual(freePeople(" +31 6 12345678, 31612345678@s.whatsapp.net ,"), ["31612345678@s.whatsapp.net"]);
  assert.throws(() => freePeople("Sherin"), /not a phone number/);
  assert.throws(() => freePeople("123@lid"), /not a phone number/);
});

test("WA_FREE_GROUPS takes group jids only", () => {
  assert.deepEqual(freeGroups(""), []);
  assert.deepEqual(freeGroups("31600000001-1700000000@g.us"), ["31600000001-1700000000@g.us"]);
  assert.throws(() => freeGroups("31612345678@s.whatsapp.net"), /not a group jid/);
});
