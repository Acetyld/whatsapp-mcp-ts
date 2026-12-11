/**
 * What arrives while the vault is locked. Every event is sealed on arrival with the inbox's public
 * key and appended to DATA_DIR/inbox.sealed; the server cannot read back what it wrote there. At the
 * next unlock the events are read in order and handled as if they came in then.
 *
 * One line per event: {"d":"2026-12-11","s":{epk,n,ct}}. The day is in the clear so the retention
 * period also holds for an inbox nobody opened.
 */
import { BufferJSON } from "baileys";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { KeyObject } from "node:crypto";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { INFO, isSealed, open, seal } from "./vaultcrypto.ts";

export type InboxEvent = { event: string; arg: unknown; at: number };

/** Baileys' reviver, plus 64-bit numbers: a Long comes out of JSON as {low, high, unsigned}. */
function revive(key: string, value: unknown): unknown {
  const v = value as { low?: unknown; high?: unknown; unsigned?: unknown } | null;
  if (v && typeof v === "object" && typeof v.low === "number" && typeof v.high === "number" && typeof v.unsigned === "boolean" && Object.keys(v).length === 3) {
    const high = v.unsigned ? v.high >>> 0 : v.high;
    return high * 4294967296 + (v.low >>> 0);
  }
  return BufferJSON.reviver(key, value);
}

export class Inbox {
  readonly file: string;
  private readonly pub: KeyObject;

  constructor(dataDir: string, pub: KeyObject) {
    this.file = path.join(dataDir, "inbox.sealed");
    this.pub = pub;
  }

  /** `at` is when the event came in (unix seconds): replay uses it where the handler would take "now". */
  append(event: string, arg: unknown, at: number = Math.floor(Date.now() / 1000)): void {
    const plain = deflateSync(Buffer.from(JSON.stringify({ e: event, a: arg, t: at }, BufferJSON.replacer), "utf8"));
    const line = JSON.stringify({ d: new Date(at * 1000).toISOString().slice(0, 10), s: seal([this.pub], INFO.inbox, plain) });
    appendFileSync(this.file, `${line}\n`, { mode: 0o600 });
  }

  private lines(): string[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, "utf8").split("\n").filter(Boolean);
  }

  count(): number {
    return this.lines().length;
  }

  bytes(): number {
    return existsSync(this.file) ? statSync(this.file).size : 0;
  }

  /** Everything in the inbox, oldest first. A line that cannot be opened is counted, not thrown. */
  read(priv: KeyObject): { events: InboxEvent[]; unreadable: number } {
    const events: InboxEvent[] = [];
    let unreadable = 0;
    const bad: string[] = [];
    for (const line of this.lines()) {
      try {
        const rec = JSON.parse(line) as { s?: unknown };
        if (!isSealed(rec.s)) throw new Error("not sealed");
        const obj = JSON.parse(inflateSync(open([priv], INFO.inbox, rec.s)).toString("utf8"), revive) as {
          e: string;
          a: unknown;
          t: number;
        };
        events.push({ event: obj.e, arg: obj.a, at: obj.t });
      } catch {
        unreadable++;
        bad.push(line);
      }
    }
    // Kept aside, still sealed, instead of lost when the inbox is cleared.
    if (bad.length) appendFileSync(`${this.file}.unreadable`, `${bad.join("\n")}\n`, { mode: 0o600 });
    return { events, unreadable };
  }

  /** After the events were stored. */
  clear(): void {
    if (existsSync(this.file)) writeFileSync(this.file, "", { mode: 0o600 });
  }

  /** Drops events older than the retention period, by their day. Returns how many went. */
  prune(retentionDays: number, nowMs: number = Date.now()): number {
    const lines = this.lines();
    if (!lines.length) return 0;
    const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString().slice(0, 10);
    const keep = lines.filter((line) => {
      try {
        return String((JSON.parse(line) as { d?: string }).d ?? "") >= cutoff;
      } catch {
        return false;
      }
    });
    if (keep.length === lines.length) return 0;
    writeFileSync(this.file, keep.length ? `${keep.join("\n")}\n` : "", { mode: 0o600 });
    return lines.length - keep.length;
  }
}
