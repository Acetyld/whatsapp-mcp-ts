import assert from "node:assert/strict";
import { test } from "node:test";
import { Approvals } from "./approvals.ts";
import { openMemoryDb } from "./db.ts";
import { Lease } from "./lease.ts";
import { Store } from "./store.ts";
import { PN } from "./test-helpers.ts";

function setup(maxPerHour = 20) {
  const store = new Store(openMemoryDb());
  return { store, a: new Approvals(store, { ttlMinutes: 30, maxPerHour }) };
}

test("propose, claim once, finish", () => {
  const { a } = setup();
  const { proposal } = a.propose(PN, "hoi", null);
  assert.equal(proposal.status, "wacht");
  const claimed = a.claim(proposal.id, "ja stuur maar");
  assert.equal(claimed.status, "bezig");
  assert.throws(() => a.claim(proposal.id, "ja"), /wacht niet op akkoord \(status: bezig\)/);
  const done = a.finish(proposal.id, { sentId: "S1" });
  assert.equal(done.status, "verstuurd");
  assert.equal(done.approval_text, "ja stuur maar");
  assert.throws(() => a.claim(proposal.id, "ja"), /status: verstuurd/);
});

test("the same text to the same chat is one proposal", () => {
  const { a } = setup();
  const one = a.propose(PN, "zelfde", null);
  const two = a.propose(PN, "zelfde", null);
  assert.equal(two.existing, true);
  assert.equal(two.proposal.id, one.proposal.id);
  const three = a.propose(PN, "zelfde", "Q1");
  assert.notEqual(three.proposal.id, one.proposal.id);
});

test("an empty approval, an empty text and a too long text are refused", () => {
  const { a } = setup();
  const { proposal } = a.propose(PN, "x", null);
  assert.throws(() => a.claim(proposal.id, "   "), /akkoord ontbreekt/);
  assert.throws(() => a.propose(PN, "  \n ", null), /lege tekst/);
  assert.throws(() => a.propose(PN, "x".repeat(5000), null), /langer dan/);
  assert.throws(() => a.claim("wa-bestaatniet", "ja"), /bestaat niet/);
});

test("proposals lapse after the TTL", () => {
  const { store, a } = setup();
  const { proposal } = a.propose(PN, "te laat", null);
  store.db.prepare("UPDATE proposals SET expires_at = 1 WHERE id = ?").run(proposal.id);
  assert.equal(a.get(proposal.id)!.status, "vervallen");
  assert.throws(() => a.claim(proposal.id, "ja"), /status: vervallen/);
});

test("withdraw, and nothing survives a restart", () => {
  const { a } = setup();
  const w = a.propose(PN, "intrekken", null).proposal;
  assert.equal(a.withdraw(w.id).status, "ingetrokken");
  assert.throws(() => a.withdraw(w.id), /status: ingetrokken/);
  const waiting = a.propose(PN, "wacht", null).proposal;
  const busy = a.propose(PN, "bezig", null).proposal;
  a.claim(busy.id, "ja");
  a.expireAllOnStart();
  assert.equal(a.get(waiting.id)!.status, "vervallen");
  assert.equal(a.get(busy.id)!.status, "onbekend");
});

test("hourly send limit", () => {
  const { a } = setup(2);
  for (const t of ["1", "2"]) {
    const p = a.propose(PN, t, null).proposal;
    a.claim(p.id, "ja");
    a.finish(p.id, { sentId: t });
  }
  const p = a.propose(PN, "3", null).proposal;
  assert.throws(() => a.claim(p.id, "ja"), /limiet bereikt/);
  assert.equal(a.get(p.id)!.status, "wacht", "a refused claim leaves the proposal waiting");
});

test("failed and unknown sends", () => {
  const { a } = setup();
  const p = a.propose(PN, "f", null).proposal;
  a.claim(p.id, "ja");
  assert.equal(a.finish(p.id, { error: "nope" }).status, "mislukt");
  const q = a.propose(PN, "u", null).proposal;
  a.claim(q.id, "ja");
  assert.equal(a.finish(q.id, { error: "Timed Out", unknown: true }).status, "onbekend");
});

test("lease: one holder, stale lease can be taken, takeover is noticed", () => {
  const store = new Store(openMemoryDb());
  const a = new Lease(store);
  const b = new Lease(store);
  assert.equal(a.tryAcquire().ok, true);
  assert.equal(b.tryAcquire().ok, false);
  assert.equal(a.tryAcquire().ok, true, "the holder may renew");
  // a's beat is 60 s old: stale, so b may take it.
  assert.equal(b.tryAcquire(Date.now() + 60_000).ok, true);
  assert.equal(a.tryAcquire().ok, false);
  a.release();
  assert.ok(store.getMeta("lease"), "releasing a lease you no longer hold leaves it alone");
  b.release();
  assert.equal(store.getMeta("lease"), null);
});
