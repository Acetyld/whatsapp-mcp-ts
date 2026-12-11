import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDb } from "./db.ts";
import { parseMessage, type ParsedMessage } from "./parse.ts";
import { Store } from "./store.ts";
import { msg, PN } from "./test-helpers.ts";

test("a deleted message leaves no text behind in the database file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "wa-db-"));
  try {
    const db = openDb(dir);
    assert.equal(db.pragma("secure_delete", { simple: true }), 1);
    const store = new Store(db);
    const marker = "geheimwoordxyzzy";
    // Enough rows that the deleted one does not share its page with the survivors only by luck.
    for (let i = 0; i < 200; i++) {
      const m = msg({ id: `M${i}`, chat: PN, message: { conversation: i === 100 ? `dit is ${marker} hier` : `bericht ${i}` } });
      assert.equal(store.saveMessage(parseMessage(m) as ParsedMessage, m), true);
    }
    db.pragma("wal_checkpoint(TRUNCATE)");
    assert.ok(readFileSync(path.join(dir, "whatsapp.db")).includes(marker), "the marker is in the file before the delete");
    db.prepare("DELETE FROM messages WHERE id = 'M100'").run();
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
    assert.equal(readFileSync(path.join(dir, "whatsapp.db")).includes(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
