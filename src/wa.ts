import makeWASocket, {
  Browsers,
  defaultReconnectPolicy,
  DisconnectReason,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  getBinaryNodeChild,
  isJidGroup,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  proto,
  useSqliteAuthState,
  WAMessageStubType,
  type AnyMessageContent,
  type BaileysEventMap,
  type BinaryNode,
  type GroupMetadata,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from "baileys";
import { readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Config } from "./config.ts";
import { openAuthDb, type DB } from "./db.ts";
import type { Groep } from "./groep.ts";
import type { Logger } from "./log.ts";
import type { MediaStore } from "./media.ts";
import { describeContent, isUnreadable, parseMessage, toSeconds } from "./parse.ts";
import type { State } from "./state.ts";
import type { MessageRow, Store } from "./store.ts";
import { sendAs } from "./uploads.ts";

export type ConnState =
  | "gestart"
  | "verbinden"
  | "koppelen"
  | "verbonden"
  | "opnieuw_verbinden"
  | "niet_verbonden"
  | "uitgelogd"
  | "vervangen";

const GROUP_META_MAX_AGE = 6 * 3600;
/** How long it must be quiet after connecting before a chat may be put away. */
const SETTLE_MS = 15_000;
/** How long a message that was delivered late holds up putting its chat away. */
const LATE_MS = 10 * 60_000;

function boomCode(err: unknown): number | undefined {
  const e = err as { output?: { statusCode?: number } } | undefined;
  return e?.output?.statusCode;
}

/** A recipient we are willing to send to: a person (phone number or LID) or a group. */
export function isSendableJid(jid: string): boolean {
  if (/^\d{6,15}@s\.whatsapp\.net$/.test(jid)) return true;
  if (/^\d{6,20}@lid$/.test(jid)) return true;
  if (/^\d{6,20}(-\d{6,12})?@g\.us$/.test(jid)) return true;
  return false;
}

/** Where the lease and the time of the last message live: readable while the vault is locked. */
export type MetaStore = State;

/** The events that carry content. While the vault is locked they go to the sealed inbox instead of the store. */
type DataHandler = (arg: never, at: number) => unknown;

export type ChatHandled = {
  /** Which of the two changes WhatsApp accepted. */
  read: boolean;
  archive: boolean;
  /** Why it stopped halfway. Null when both went through. */
  stopped: string | null;
};

export class WhatsApp {
  readonly cfg: Config;
  readonly log: Logger;
  readonly meta: MetaStore;
  /** The messages database. Null while the vault is locked. */
  store: Store | null = null;
  /** Takes the events that arrive while locked (the sealed inbox). Set by main.ts when there is a vault. */
  sink: ((event: string, arg: unknown, at: number) => void) | null = null;
  /** The key of the login database: undefined without a vault, null while it has never been unlocked. */
  authKey: Buffer | null | undefined = undefined;
  private handlers = new Map<string, DataHandler>();
  private replaying = false;
  sock: WASocket | null = null;
  /** On-demand history requests to the phone, by their request id: what came back so far. */
  private historyRequests = new Map<
    string,
    { chat: string; stored: number; received: number; media: boolean; voiceLeft: number; voiceSkipped: number; done: () => void }
  >();
  state: ConnState = "gestart";
  stateSince = Date.now();
  lastError: string | null = null;
  me: { jid: string | null; lid: string | null; name: string | null } = { jid: null, lid: null, name: null };
  isOnline: boolean | null = null;
  /** When WhatsApp said, on this connection, that it handed over everything that was waiting. Null until then. */
  caughtUpAt: number | null = null;
  /** When the last message from that backlog was stored. */
  private lastBacklogAt = 0;
  /** Per chat when a message from someone else last came in late: with an earlier time than one already there. */
  private lateAt = new Map<string, number>();
  lastInboundAt: number | null = null;
  /** Downloads photos and voice messages (and transcribes the voice ones). Set by main.ts. */
  media: MediaStore | null = null;
  /** The one group that works while the vault is locked. Set by the runtime when it is configured. */
  groep: Groep | null = null;
  /** Ordinary sends that Baileys is working on. */
  private onderweg = new Set<{ jid: string; check?: () => void }>();
  /** Called each time the connection opens. Set by main.ts. */
  onOpen: (() => void) | null = null;
  private closeAuth: (() => void) | null = null;
  private pairing: {
    number: string;
    resolve: (code: string) => void;
    reject: (err: Error) => void;
    requested: boolean;
  } | null = null;
  private groupFetches = new Map<string, Promise<GroupMetadata | null>>();
  private registered = false;
  private lastQrAt = 0;
  private stopped = false;

  constructor(cfg: Config, log: Logger, meta: MetaStore) {
    this.cfg = cfg;
    this.log = log;
    this.meta = meta;
    const last = meta.getMeta("last_inbound_at");
    this.lastInboundAt = last ? Number(last) : null;
    this.defineHandlers();
  }

  private get st(): Store {
    if (!this.store) throw new Error("de WhatsApp-kluis is vergrendeld");
    return this.store;
  }

  /** The vault opened: from here on events are stored directly. */
  attach(store: Store, media: MediaStore | null): void {
    this.store = store;
    this.media = media;
    if (this.me.jid && this.me.lid) store.addLidMapping(this.me.lid, this.me.jid);
    store.ownJid = this.me.jid;
  }

  /** The vault locked: from here on events go to the sealed inbox. */
  detach(): void {
    this.store = null;
    this.media = null;
  }

  get started(): boolean {
    return this.sock !== null;
  }

  private setState(s: ConnState, error?: string | null): void {
    if (s !== this.state) {
      this.state = s;
      this.stateSince = Date.now();
      this.log.info({ state: s }, "connection state");
    }
    if (error !== undefined) this.lastError = error;
  }

  get isRegistered(): boolean {
    return this.registered;
  }

  /** The install-time patch for Baileys #2553 (see scripts/patch-baileys.mjs) must be in place. */
  checkPresencePatch(): boolean {
    try {
      const file = path.join(path.dirname(createRequire(import.meta.url).resolve("baileys/package.json")), "lib/Socket/socket.js");
      const ok = readFileSync(file, "utf8").includes("patched: Baileys #2553");
      if (!ok) this.log.error("Baileys #2553 patch missing: the account will show online and the phone gets no notifications");
      return ok;
    } catch {
      return false;
    }
  }

  async start(): Promise<void> {
    this.checkPresencePatch();
    if (this.authKey === null) throw new Error("de WhatsApp-kluis is nog niet ontgrendeld: de login kan niet worden geopend");
    const authDb: DB = openAuthDb(this.cfg.dataDir, this.authKey);
    const auth = await useSqliteAuthState({ dbPath: path.join(this.cfg.dataDir, "auth.db"), database: authDb });
    this.closeAuth = () => {
      auth.close();
      // Baileys only closes a handle it opened itself.
      if (authDb.open) authDb.close();
    };
    this.registered = Boolean(auth.state.creds.registered || auth.state.creds.me?.id);

    let version: [number, number, number] | undefined;
    try {
      const latest = await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(8000) });
      version = latest.version as [number, number, number];
    } catch {
      this.log.warn("could not fetch the latest WhatsApp Web version, using the built-in one");
    }

    const waLog = this.log.child({ mod: "baileys" });
    waLog.level = this.cfg.baileysLogLevel;

    const sock = makeWASocket({
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, waLog) },
      ...(version ? { version } : {}),
      logger: waLog,
      browser: Browsers.macOS("Chrome"),
      autoConnect: false,
      reconnect: (ctx) => {
        const delay = defaultReconnectPolicy(ctx);
        if (delay === false) {
          if (ctx.statusCode === DisconnectReason.loggedOut) this.setState("uitgelogd", "uitgelogd op de telefoon");
          else if (ctx.statusCode === DisconnectReason.connectionReplaced)
            this.setState("vervangen", "een ander proces gebruikt dezelfde koppeling");
          else if (!ctx.isLoggedIn) this.setState("niet_verbonden", "koppelen niet afgerond");
          else this.setState("niet_verbonden", `verbinding gesloten (${ctx.statusCode ?? "onbekend"})`);
        } else {
          this.setState("opnieuw_verbinden", `verbinding verbroken (${ctx.statusCode ?? "onbekend"})`);
          this.log.info({ attempt: ctx.attempt, delay, statusCode: ctx.statusCode }, "reconnecting");
        }
        return delay;
      },
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      // Only our own messages: answering a retry request with someone else's message would
      // re-send it as ours (Baileys advisory, fixed in 7.0.2 with this rule).
      getMessage: (key) => this.opnieuw(key),
      cachedGroupMetadata: (jid) => this.ledenVoorVerzending(jid),
    });
    this.sock = sock;

    this.on(sock, "creds.update", async () => {
      await auth.saveCreds();
      this.registered = Boolean(auth.state.creds.registered || auth.state.creds.me?.id);
    });
    this.on(sock, "connection.update", (u) => this.onConnection(u));
    this.bindData(sock);

    if (this.registered) {
      this.setState("verbinden");
      await this.connect();
    } else {
      this.setState("niet_verbonden", "nog niet gekoppeld, gebruik de tool koppelen");
    }
  }

  /** Every event handler is guarded: one bad event must not take the process (and the login) down. */
  /**
   * Ask the phone for up to `count` messages from before the oldest message stored for this chat
   * (WhatsApp's on-demand history sync). The phone must be online. Resolves with what was stored,
   * or after `waitMs` when no answer came.
   */
  async fetchHistory(
    chat: string,
    count: number,
    opts: { media?: boolean; voiceMax?: number; waitMs?: number } = {},
  ): Promise<{ gevraagd: number; ontvangen: number; opgeslagen: number; antwoord: boolean; spraak_overgeslagen: number }> {
    const waitMs = opts.waitMs ?? 30_000;
    if (!this.sock || this.state !== "verbonden") throw new Error("niet verbonden met WhatsApp");
    const anchor = this.st.db
      .prepare(
        `SELECT id, from_me, ts FROM messages WHERE chat_jid = ? AND raw IS NOT NULL AND id NOT LIKE 'import-%'
         ORDER BY ts ASC LIMIT 1`,
      )
      .get(chat) as { id: string; from_me: number; ts: number } | undefined;
    // The phone only answers an on-demand request that names a message it has (tried 2026-12-07: a
    // request without a message id gets no answer at all).
    if (!anchor)
      throw new Error(
        "nog geen bericht van deze chat bewaard, en de telefoon geeft alleen geschiedenis terug vanaf een bekend bericht. Zodra er een nieuw bericht in de chat komt, kan het wel; of importeer een chat-export",
      );
    let answered = false;
    let finish!: () => void;
    const answer = new Promise<void>((resolve) => (finish = resolve));
    const entry = {
      chat,
      stored: 0,
      received: 0,
      media: opts.media ?? false,
      voiceLeft: opts.voiceMax ?? 25,
      voiceSkipped: 0,
      done: () => ((answered = true), finish()),
    };
    const id = await this.sock.fetchMessageHistory(
      count,
      { remoteJid: chat, fromMe: anchor.from_me === 1, id: anchor.id },
      anchor.ts * 1000,
    );
    this.historyRequests.set(id, entry);
    await Promise.race([answer, new Promise((r) => setTimeout(r, waitMs))]);
    // A late answer is still stored; forget the request after a while.
    setTimeout(() => this.historyRequests.delete(id), 5 * 60_000).unref();
    return {
      gevraagd: count,
      ontvangen: entry.received,
      opgeslagen: entry.stored,
      antwoord: answered,
      spraak_overgeslagen: entry.voiceSkipped,
    };
  }

  /** Asks our own phone to upload an expired media file again (media retry receipt to our own account). */
  async reupload(msg: WAMessage): Promise<WAMessage> {
    if (!this.sock || this.state !== "verbonden") throw new Error("niet verbonden met WhatsApp");
    return this.sock.updateMediaMessage(msg);
  }

  /**
   * The handlers for events with content. Defined once, apart from the socket, so the sealed inbox
   * can be read in before WhatsApp is connected.
   */
  private defineHandlers(): void {
    this.define("messages.upsert", ({ messages, type }) => this.onMessages(messages, type));
    this.define("messages.update", (updates, at) => this.onMessageUpdates(updates, at));
    this.define("messages.reaction", (list, at) => {
      for (const r of list) {
        if (!r.key.id) continue;
        const reactor = r.reaction.key?.fromMe
          ? "me"
          : (r.reaction.key?.participant || r.reaction.key?.remoteJid || "unknown");
        const ms = toSeconds(r.reaction.senderTimestampMs);
        this.st.applyReaction(r.key.id, reactor, r.reaction.text ?? "", ms ? Math.floor(ms / 1000) : at);
      }
    });
    this.define("messages.delete", (d, at) => {
      if ("all" in d) this.st.deleteChat(d.jid);
      else {
        for (const k of d.keys) {
          if (!k.id) continue;
          this.st.applyRevoke(k.id, at);
          this.media?.remove(k.id);
        }
      }
    });
    this.define("chats.upsert", (chats) => this.onChats(chats));
    this.define("chats.update", (chats) => this.onChats(chats));
    this.define("chats.delete", (jids) => jids.forEach((j) => this.st.deleteChat(j)));
    this.define("contacts.upsert", (c) => this.st.upsertContacts(c));
    this.define("contacts.update", (c) => this.st.upsertContacts(c));
    this.define("lid-mapping.update", (m) => this.st.addLidMapping(m.lid, m.pn));
    // History sync: names, chats and LID mappings only. Messages from before the pairing are
    // not stored (privacy choice); new messages arrive through messages.upsert.
    this.define("messaging-history.set", (h) => {
      for (const m of h.lidPnMappings ?? []) this.st.addLidMapping(m.lid, m.pn);
      this.st.upsertContacts(h.contacts ?? []);
      this.onChats(h.chats ?? []);
      // The answer to our own geschiedenis_ophalen request: store its messages (only that chat).
      const req = h.peerDataRequestSessionId ? this.historyRequests.get(h.peerDataRequestSessionId) : undefined;
      this.log.info(
        { messages: h.messages?.length ?? 0, chats: h.chats?.length ?? 0, onDemand: Boolean(h.peerDataRequestSessionId), ours: Boolean(req) },
        "history sync",
      );
      if (req) {
        for (const msg of h.messages ?? []) {
          req.received++;
          try {
            const p = parseMessage(msg);
            if (p.type !== "message" || this.st.canonical(p.chatJid, p.chatAlt) !== req.chat) continue;
            if (this.st.saveMessage(p, msg)) {
              req.stored++;
              // Old history can be huge: media only when asked, and only a few voice messages transcribed.
              if (req.media) {
                const voice = p.kind === "voice" || p.kind === "audio";
                const transcribe = !voice || req.voiceLeft > 0;
                if (voice) {
                  if (transcribe) req.voiceLeft--;
                  else req.voiceSkipped++;
                }
                this.media?.handle(p, msg, { transcribe });
              }
            }
          } catch {
            // One unreadable message must not drop the rest.
          }
        }
        req.done();
      }
    });
    this.define("groups.upsert", (groups) => {
      for (const g of groups) this.st.setGroupMeta(g.id, g.subject ?? null, g);
    });
    this.define("groups.update", (groups) => {
      for (const g of groups) {
        if (!g.id) continue;
        if (g.subject) this.st.upsertChat(g.id, { name: g.subject });
        this.st.invalidateGroupMeta(g.id);
      }
    });
    this.define("group-participants.update", (u) => this.st.invalidateGroupMeta(u.id));
  }

  private define<K extends keyof BaileysEventMap>(event: K, fn: (arg: BaileysEventMap[K], at: number) => unknown): void {
    this.handlers.set(event, fn as DataHandler);
  }

  /**
   * With the vault open a content event is handled at once; locked, it is sealed into the inbox and
   * handled at the next unlock (replay), with the time it came in.
   */
  private bindData(sock: WASocket): void {
    for (const event of this.handlers.keys()) {
      this.on(sock, event as keyof BaileysEventMap, (arg) => this.ingest(event, arg));
    }
  }

  /** One content event as it comes off the socket: stored at once, or sealed when the vault is locked. */
  ingest(event: string, arg: unknown, at: number = Math.floor(Date.now() / 1000)): unknown {
    const fn = this.handlers.get(event) as ((arg: unknown, at: number) => unknown) | undefined;
    if (!fn) return undefined;
    // Before the choice between storing and sealing, and not in replay: once per event, open or locked.
    this.groep?.zie(event, arg);
    if (this.store) return fn(arg, at);
    this.seal(event, arg, at);
    return undefined;
  }

  private seal(event: string, arg: unknown, at: number): void {
    if (!this.sink) return;
    let packed: unknown = arg;
    if (event === "messages.upsert") {
      // As protobuf bytes, the form the store keeps too: JSON would lose the 64-bit numbers.
      const a = arg as BaileysEventMap["messages.upsert"];
      packed = {
        type: a.type,
        messages: a.messages.map((m) => Buffer.from(proto.WebMessageInfo.encode(m as proto.IWebMessageInfo).finish())),
      };
      for (const m of a.messages) if (!m.key?.fromMe && m.message) this.markInbound(toSeconds(m.messageTimestamp) || at);
    } else if (event === "messaging-history.set") {
      // Messages from a history sync are never stored (only on our own request, which needs an open vault).
      const h = arg as BaileysEventMap["messaging-history.set"];
      packed = { contacts: h.contacts, chats: h.chats, lidPnMappings: h.lidPnMappings, messages: [] };
    }
    this.sink(event, packed, at);
  }

  /** One event from the sealed inbox, handled as when it came in. Media is fetched afterwards (backfill). */
  replay(event: string, arg: unknown, at: number): void {
    const fn = this.handlers.get(event);
    if (!fn) return;
    let a = arg;
    if (event === "messages.upsert") {
      const p = arg as { type: string; messages: Uint8Array[] };
      a = { type: p.type, messages: p.messages.map((b) => proto.WebMessageInfo.decode(b) as WAMessage) };
    }
    this.replaying = true;
    try {
      fn(a as never, at);
    } finally {
      this.replaying = false;
    }
  }

  private on<K extends keyof BaileysEventMap>(sock: WASocket, event: K, fn: (arg: BaileysEventMap[K]) => unknown): void {
    sock.ev.on(event, (arg: BaileysEventMap[K]) => {
      const report = (err: unknown) =>
        this.log.error({ event, error: (err as Error)?.name ?? "Error", statusCode: boomCode(err) }, "event handler failed");
      try {
        const r = fn(arg);
        if (r instanceof Promise) r.catch(report);
      } catch (err) {
        report(err);
      }
    });
  }

  private async connect(): Promise<void> {
    try {
      await this.sock!.connect();
    } catch (err) {
      this.log.warn({ statusCode: boomCode(err) }, "connect failed");
    }
  }

  private onConnection(u: Partial<BaileysEventMap["connection.update"]>): void {
    if (u.qr) this.lastQrAt = Date.now();
    if (u.qr && this.pairing && !this.pairing.requested) {
      this.sendPairingRequest();
    } else if (u.qr && !this.pairing) {
      // Not asked to pair: do not keep a QR loop running.
      void this.sock?.disconnect();
    }
    if (u.connection === "connecting" && this.state !== "koppelen") this.setState("verbinden");
    if (u.connection === "open") {
      this.pairing = null;
      const user = this.sock?.user;
      this.me = {
        jid: user?.id ? jidNormalizedUser(user.id) : null,
        lid: user?.lid ? jidNormalizedUser(user.lid) : null,
        name: user?.name ?? user?.notify ?? null,
      };
      if (this.store) {
        if (this.me.jid && this.me.lid) this.store.addLidMapping(this.me.lid, this.me.jid);
        this.store.ownJid = this.me.jid;
      }
      this.setState("verbonden", null);
      void this.goUnavailable();
      this.onOpen?.();
      this.groep?.verbonden();
    }
    if (u.receivedPendingNotifications !== undefined) this.caughtUpAt = u.receivedPendingNotifications ? Date.now() : null;
    if (u.isOnline === true) {
      this.isOnline = true;
      void this.goUnavailable();
    } else if (u.isOnline === false) {
      this.isOnline = false;
    }
    if (u.connection === "close") {
      this.groep?.ledenGewijzigd();
      this.caughtUpAt = null;
      const code = boomCode(u.lastDisconnect?.error);
      this.log.info({ statusCode: code, by: u.lastDisconnect?.initiatedBy }, "connection closed");
      if (code === DisconnectReason.loggedOut) {
        this.registered = false;
        this.setState("uitgelogd", "uitgelogd op de telefoon; koppel opnieuw met de tool koppelen");
      }
      if (this.pairing?.requested && code !== DisconnectReason.restartRequired) {
        this.pairing.reject(new Error(`koppelen afgebroken (${code ?? "onbekend"})`));
        this.pairing = null;
      }
    }
  }

  /**
   * Keep the phone's notifications: WhatsApp sends them only while no linked device is active.
   * Baileys can still mark the account online with markOnlineOnConnect off (issue #2553).
   */
  async goUnavailable(): Promise<void> {
    if (!this.cfg.presenceUnavailable || !this.sock) return;
    try {
      await this.sock.sendPresenceUpdate("unavailable");
    } catch (err) {
      this.log.warn({ statusCode: boomCode(err) }, "could not set presence unavailable");
    }
  }

  private onChats(chats: Partial<{ id?: string | null; name?: string | null; archived?: boolean | null; conversationTimestamp?: unknown }>[]): void {
    for (const c of chats) {
      if (!c.id) continue;
      // conversationTimestamp is when the chat last had activity: lets chats list (and find) every chat
      // from the initial sync, also before a message is stored there.
      const ts = toSeconds(c.conversationTimestamp);
      this.st.upsertChat(c.id, {
        name: c.name ?? null,
        archived: c.archived ?? null,
        lastMessageAt: ts > 0 ? ts : null,
      });
    }
  }

  onMessages(messages: WAMessage[], type: string): void {
    let stored = 0;
    for (const msg of messages) {
      if (msg.key?.fromMe && msg.key.id && this.meta.isRefused(msg.key.id)) continue;
      try {
        const p = parseMessage(msg);
        this.trackUnreadable(msg);
        switch (p.type) {
          case "message":
            if (this.st.saveMessage(p, msg)) {
              stored++;
              if (!p.fromMe) {
                this.markInbound(p.ts);
                const chat = this.st.canonical(p.chatJid, p.chatAlt)!;
                if (this.st.lastMessage(chat)?.id !== p.id) this.lateAt.set(chat, Date.now());
                if (type === "append" && !this.replaying) this.lastBacklogAt = Date.now();
              }
              // Fire and forget: the queue inside MediaStore does the work, one file at a time.
              // Not during a replay of the inbox: a later event may delete this message again.
              if (!this.replaying) this.media?.handle(p, msg);
            }
            break;
          case "edit":
            this.st.applyEdit(p.targetId, p.text, p.ts);
            break;
          case "revoke":
            this.st.applyRevoke(p.targetId, p.ts);
            this.media?.remove(p.targetId);
            break;
          case "reaction":
            this.st.applyReaction(p.targetId, p.reactorJid, p.emoji, p.ts);
            break;
          case "ignore":
            break;
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message, id: msg.key?.id }, "could not store message");
      }
    }
    if (stored) this.log.info({ type, stored, received: messages.length }, "messages stored");
  }

  /** Remembers what came in but cannot be shown, and forgets it once it is delivered readable. */
  private trackUnreadable(msg: WAMessage): void {
    const { remoteJid, remoteJidAlt, id } = msg.key ?? {};
    if (!remoteJid || !id || msg.key.fromMe) return;
    // Under the phone number when WhatsApp sent it along, like a stored message.
    const chat = this.st.canonical(remoteJid, isJidGroup(remoteJid) ? null : remoteJidAlt);
    if (!chat) return;
    if (isUnreadable(msg)) this.st.noteUnreadable(chat, id, toSeconds(msg.messageTimestamp) || Math.floor(Date.now() / 1000));
    else if (msg.message) this.st.clearUnreadable(chat, id);
  }

  private onMessageUpdates(updates: BaileysEventMap["messages.update"], at: number): void {
    for (const { key, update } of updates) {
      if (!key.id) continue;
      if (update.messageStubType === WAMessageStubType.REVOKE && update.message === null) {
        this.st.applyRevoke(key.id, at);
        this.media?.remove(key.id);
        continue;
      }
      const edited = update.message?.editedMessage?.message;
      if (edited) {
        const d = describeContent(normalizeMessageContent(edited));
        this.st.applyEdit(key.id, d?.text ?? null, toSeconds(update.messageTimestamp) || at);
      }
    }
  }

  private markInbound(ts: number): void {
    const t = Math.max(ts, this.lastInboundAt ?? 0);
    this.lastInboundAt = t;
    this.meta.setMeta("last_inbound_at", String(t));
  }

  private sendPairingRequest(): void {
    const p = this.pairing;
    if (!p || p.requested || !this.sock) return;
    p.requested = true;
    this.setState("koppelen");
    this.sock
      .requestPairingCode(p.number)
      .then((code) => p.resolve(code))
      .catch((err: Error) => p.reject(err));
  }

  /** Ask WhatsApp for an 8-character pairing code for this number. */
  async requestPairing(numberRaw: string): Promise<string> {
    if (this.state === "uitgelogd") await this.resetAuth();
    if (this.registered) {
      throw new Error("al gekoppeld; ontkoppel eerst op de telefoon (Gekoppelde apparaten) als je opnieuw wilt koppelen");
    }
    const number = numberRaw.replace(/\D/g, "").replace(/^00/, "").replace(/^0(?=6)/, "31");
    if (!/^\d{8,15}$/.test(number)) throw new Error("ongeldig telefoonnummer, gebruik internationaal formaat zoals 31612345678");
    if (!this.sock) throw new Error("server nog niet gestart");
    if (this.pairing) this.pairing.reject(new Error("vervangen door een nieuwe koppelpoging"));
    const code = new Promise<string>((resolve, reject) => {
      this.pairing = { number, resolve, reject, requested: false };
    });
    code.catch(() => {}); // handled through the race below; avoids an unhandled rejection when it is replaced
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("WhatsApp gaf binnen 25 seconden geen koppelcode")), 25_000);
      timer.unref();
    });
    // connect() resolves only once the connection is open, which needs the code first: do not await it.
    if (["closed", "idle"].includes(this.sock.getStatus())) void this.connect();
    // Already connected and showing a QR (an earlier attempt): ask right away instead of waiting for the next QR.
    else if (Date.now() - this.lastQrAt < 60_000) this.sendPairingRequest();
    try {
      return await Promise.race([code, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * After a logout the stored keys are dead and Baileys keeps them: start over with an empty
   * auth store and a new socket. Messages and contacts stay.
   */
  private async resetAuth(): Promise<void> {
    this.log.info("resetting auth after logout");
    try {
      await this.sock?.disconnect();
    } catch {
      /* already closed */
    }
    this.sock = null;
    this.closeAuth?.();
    this.closeAuth = null;
    for (const f of ["auth.db", "auth.db-wal", "auth.db-shm"]) {
      rmSync(path.join(this.cfg.dataDir, f), { force: true });
    }
    this.registered = false;
    this.me = { jid: null, lid: null, name: null };
    await this.start();
  }

  /**
   * Lets go of the socket and the login database, so the files can be re-encrypted. start() brings
   * it back.
   */
  async suspend(): Promise<void> {
    try {
      await this.sock?.disconnect();
    } catch {
      /* already closed */
    }
    this.sock = null;
    this.closeAuth?.();
    this.closeAuth = null;
    this.setState("gestart");
  }

  ensureConnected(): WASocket {
    if (!this.sock || this.state !== "verbonden") {
      throw new Error(
        `WhatsApp is niet verbonden (status: ${this.state}${this.lastError ? `, ${this.lastError}` : ""})`,
      );
    }
    return this.sock;
  }

  /** Group metadata with a cache and one fetch per group at a time. */
  async groupMetadata(jid: string, fresh = false): Promise<GroupMetadata | null> {
    const cached = fresh ? null : this.st.getGroupMeta<GroupMetadata>(jid, GROUP_META_MAX_AGE);
    if (cached) return cached;
    const inFlight = this.groupFetches.get(jid);
    if (inFlight) return inFlight;
    const sock = this.ensureConnected();
    const p = sock
      .groupMetadata(jid)
      .then((meta) => {
        this.st.setGroupMeta(jid, meta.subject ?? null, meta);
        return meta;
      })
      .catch((err: Error) => {
        this.log.warn({ statusCode: boomCode(err) }, "group metadata failed");
        return null;
      })
      .finally(() => this.groupFetches.delete(jid));
    this.groupFetches.set(jid, p);
    return p;
  }

  /** Check a recipient before a proposal is made. Returns the jid to send to. */
  async checkRecipient(jid: string): Promise<string> {
    return (await this.findRecipient(jid, () => this.groupMetadata(jid))).jid;
  }

  /** The same check for akkoord_voorbeeld: a group is always asked for anew, and nothing is stored. */
  async lookUpRecipient(jid: string): Promise<{ jid: string; group: GroupMetadata | null }> {
    return this.findRecipient(jid, () => this.ensureConnected().groupMetadata(jid).catch(() => null));
  }

  private async findRecipient(
    jid: string,
    fetchGroup: () => Promise<GroupMetadata | null>,
  ): Promise<{ jid: string; group: GroupMetadata | null }> {
    if (!isSendableJid(jid)) throw new Error(`ongeldige ontvanger ${jid}`);
    const sock = this.ensureConnected();
    if (isJidGroup(jid)) {
      const meta = await fetchGroup();
      if (!meta) throw new Error("groep niet gevonden of je bent geen lid");
      if (meta.announce) {
        const mine = new Set([this.me.jid, this.me.lid].filter(Boolean));
        const meAdmin = meta.participants.some(
          (p) => (mine.has(jidNormalizedUser(p.id)) || mine.has(jidNormalizedUser(p.phoneNumber ?? ""))) && p.admin,
        );
        if (!meAdmin) throw new Error("in deze groep mogen alleen beheerders berichten sturen");
      }
      return { jid, group: meta };
    }
    if (isPnUser(jid)) {
      const res = await sock.onWhatsApp(jid.split("@")[0]!);
      const hit = res?.find((r) => r.exists);
      if (!hit) throw new Error("dit nummer staat niet op WhatsApp");
      return { jid: jidNormalizedUser(hit.jid), group: null };
    }
    if (isLidUser(jid)) return { jid, group: null };
    throw new Error(`ongeldige ontvanger ${jid}`);
  }

  /** Why a chat may not be put away after reading up to this message, or null when there is nothing else. */
  private unseen(chat: string, messageId: string): string | null {
    if (this.st.lastMessage(chat)?.id !== messageId) return "er staat een nieuwer bericht in deze chat, lees hem opnieuw met berichten";
    if (this.st.hasUnreadable(chat))
      return "er kwam iets binnen dat deze server niet kan tonen (een gemiste oproep of een onleesbaar bericht), laat deze chat staan voor de gebruiker";
    // Not at the bottom of berichten, so the id does not tell: it may have come in after the caller read.
    if (Date.now() - (this.lateAt.get(chat) ?? 0) < LATE_MS)
      return "er kwam net een bericht binnen met een eerder tijdstip, lees de chat opnieuw en probeer het over tien minuten nog eens";
    return null;
  }

  /** After connecting, what was waiting comes in through a queue of its own: only settled once that has been quiet. */
  private get settled(): boolean {
    return this.caughtUpAt !== null && Date.now() - Math.max(this.caughtUpAt, this.lastBacklogAt) >= SETTLE_MS;
  }

  /**
   * Marks a chat read and archives it, or with undo: out of the archive and unread again. Both are
   * settings WhatsApp syncs between the owner's own devices (app state). No read receipt goes out, so
   * the other person sees no blue ticks, and nothing is sent or deleted.
   *
   * messageId is the last message the caller read. When there is something it has not seen, nothing
   * changes; when that comes in halfway, what was done is put back. The range that goes along tells
   * the phone up to which message this holds.
   */
  async setHandled(chat: string, messageId: string, undo = false): Promise<ChatHandled> {
    const sock = this.ensureConnected();
    if (!this.settled) throw new Error("WhatsApp haalt nog berichten op na het verbinden. Er is niets gewijzigd; probeer het over een minuut opnieuw");
    // Baileys holds events back for a moment: hand over what is waiting before looking for newer messages.
    const check = () => {
      sock.ev.flush();
      return undo ? null : this.unseen(chat, messageId);
    };
    const before = check();
    if (before) throw new Error(`${before}. Er is niets gewijzigd`);
    const out: ChatHandled = { read: false, archive: false, stopped: null };
    const change = async (step: "read" | "archive", on: boolean) => {
      const last = this.st.lastMessage(chat);
      if (!last) throw new Error("geen berichten van deze chat bewaard");
      const { jid, range } = this.chatRange(chat, last);
      // The only call in this server that changes something in WhatsApp besides sending (guarded by a test).
      await sock.chatModify(step === "read" ? { markRead: on, lastMessages: range } : { archive: on, lastMessages: range }, jid);
      out[step] = on !== undo;
      // Baileys reports this back as chats.update too, a moment later.
      if (step === "archive") this.store?.upsertChat(chat, { archived: on });
    };
    try {
      for (const step of undo ? (["archive", "read"] as const) : (["read", "archive"] as const)) {
        await change(step, !undo);
        out.stopped = check();
        if (!out.stopped) continue;
        if (out.archive) await change("archive", false);
        await change("read", false);
        out.stopped += "; wat al gewijzigd was, is teruggezet";
        break;
      }
    } catch (err) {
      const why = (err as Error).message;
      if (out.stopped) out.stopped += `; terugzetten lukte niet (${why})`;
      else if (out.read && out.archive) out.stopped = `gedaan, maar niet meer te controleren of er intussen iets binnenkwam (${why})`;
      else out.stopped = `niet bevestigd door WhatsApp (${why})`;
    }
    this.log.info({ undo, read: out.read, archive: out.archive, stopped: out.stopped !== null }, "chat handled");
    return out;
  }

  /**
   * How the phone knows this chat, and up to which message a change holds. The phone keeps a person's
   * chat under the LID once it has one, and ignores an archive change under the phone number then.
   */
  private chatRange(chat: string, last: MessageRow): { jid: string; range: proto.SyncActionValue.ISyncActionMessageRange } {
    const key = this.st.getWAMessage(last.id)?.key;
    const from = key?.remoteJid ? jidNormalizedUser(key.remoteJid) : null;
    const jid = isJidGroup(chat) ? chat : from && isLidUser(from) ? from : (this.st.lidForPn(chat) ?? chat);
    const range: proto.SyncActionValue.ISyncActionMessageRange = { lastMessageTimestamp: last.ts };
    // An imported message has an id WhatsApp does not know, and in a group the key must name the sender:
    // without those the time alone has to do.
    const participant = key?.participant ? jidNormalizedUser(key.participant) : undefined;
    if (key?.id && !last.id.startsWith("import-") && (!isJidGroup(chat) || key.fromMe || participant)) {
      range.messages = [{ key: { remoteJid: jid, id: key.id, fromMe: Boolean(key.fromMe), ...(participant ? { participant } : {}) }, timestamp: last.ts }];
    }
    return { jid, range };
  }

  /** Whether a new message takes a chat out of the archive ("Keep chats archived" is off on the phone). */
  get newMessageUnarchives(): boolean {
    return Boolean(this.sock?.authState?.creds?.accountSettings?.unarchiveChats);
  }

  /** For Baileys: a message of our own that a device asks for again. It goes to the chat of the question. */
  async opnieuw(key: WAMessageKey): Promise<proto.IMessage | undefined> {
    if (!key.id) return undefined;
    const own = this.store?.getWAMessage(key.id, { fromMeOnly: true }) ?? this.groep?.eigenBericht(key);
    // Never a message of one group to somewhere else.
    const [from, to] = [own?.key.remoteJid ?? "", key.remoteJid ?? ""];
    if ((isJidGroup(from) || isJidGroup(to)) && from !== to) return undefined;
    if (own && this.groep && to === this.groep.g.jid && !(await this.groep.magOpnieuw(key))) return undefined;
    return own?.message ?? undefined;
  }

  /** For Baileys: who gets a message to this group. Asked while the message is prepared, also when it is sent again. */
  async ledenVoorVerzending(jid: string): Promise<GroupMetadata | undefined> {
    const checks = [...this.onderweg].filter((s) => s.jid === jid).map((s) => s.check);
    return (await this.groep?.ledenVoor(jid, checks)) ?? this.store?.getGroupMeta<GroupMetadata>(jid, GROUP_META_MAX_AGE) ?? undefined;
  }

  /** check runs again halfway, after an attachment was uploaded: an error there stops the message. */
  private async verzend(sock: WASocket, jid: string, content: AnyMessageContent, quoted: WAMessage | null, check?: () => void): Promise<WAMessage | undefined> {
    const s = { jid, check };
    this.onderweg.add(s);
    try {
      return await sock.sendMessage(jid, content, { messageId: this.nieuwId(), ...(quoted ? { quoted } : {}) });
    } finally {
      this.onderweg.delete(s);
    }
  }

  /** The id is chosen before sending, because Baileys can hand the message back before sendMessage returns. */
  nieuwId(): string {
    const id = generateMessageIDV2(this.me.jid ?? undefined);
    this.meta.noteSent(id);
    return id;
  }

  /** The members as WhatsApp gives them now. Not stored, so it works while locked. */
  async groepLeden(jid: string): Promise<GroupMetadata> {
    return this.ensureConnected().groupMetadata(jid);
  }

  /**
   * onHandOver is called right before the message goes to Baileys: an error before that is certain not to
   * have sent anything, an error after it is not.
   */
  async sendText(jid: string, text: string, quotedId: string | null, onHandOver?: () => void): Promise<string> {
    const sock = this.ensureConnected();
    const quoted = quotedId ? this.st.getWAMessage(quotedId) : null;
    if (quotedId && !quoted) throw new Error(`bericht ${quotedId} om te citeren niet gevonden`);
    onHandOver?.();
    const sent = await this.verzend(sock, jid, { text }, quoted, onHandOver);
    if (!sent?.key?.id) throw new Error("WhatsApp gaf geen bericht-id terug");
    this.onMessages([sent], "sent");
    void this.goUnavailable();
    return sent.key.id;
  }

  /** Sends a file as photo, video, audio or document, with the text as caption (not for audio). */
  async sendMedia(
    jid: string,
    file: { buffer: Buffer; mime: string; soort: string; name: string },
    caption: string,
    quotedId: string | null,
    onHandOver?: () => void,
  ): Promise<string> {
    const sock = this.ensureConnected();
    const quoted = quotedId ? this.st.getWAMessage(quotedId) : null;
    if (quotedId && !quoted) throw new Error(`bericht ${quotedId} om te citeren niet gevonden`);
    const cap = caption.trim() ? { caption } : {};
    const as = sendAs(file.soort);
    const content: AnyMessageContent =
      as === "image"
        ? { image: file.buffer, mimetype: file.mime, ...cap }
        : as === "video"
          ? { video: file.buffer, mimetype: file.mime, ...cap }
          : as === "audio"
            ? { audio: file.buffer, mimetype: file.mime }
            : { document: file.buffer, mimetype: file.mime, fileName: file.name, ...cap };
    onHandOver?.();
    const sent = await this.verzend(sock, jid, content, quoted, onHandOver);
    if (!sent?.key?.id) throw new Error("WhatsApp gaf geen bericht-id terug");
    this.onMessages([sent], "sent");
    void this.goUnavailable();
    return sent.key.id;
  }

  /** A message WhatsApp refused was stored when it left, but it is not in the chat. */
  dropRefused(id: string): void {
    // Remembered on disk: Baileys can still hand it over afterwards, or it waits in the sealed inbox.
    this.meta.noteRefused(id);
    this.groep?.geweigerd(id);
    this.store?.dropRefused(id);
  }

  /**
   * WhatsApp's own answer to a message. Baileys returns as soon as the message is on the line, and a
   * refusal (error in the ack) only comes after that. Start watching before sending: the answer can be quick.
   * Only a 4xx is a refusal. With any other error (a fault at WhatsApp) it is not certain what happened.
   */
  watchAcks(): { answer: (id: string, waitMs: number) => Promise<"aangenomen" | "geweigerd" | "onzeker">; stop: () => void } {
    const ws = this.ensureConnected().ws;
    const seen = new Map<string, "aangenomen" | "geweigerd" | "onzeker">();
    let wake: (() => void) | null = null;
    const onAck = (node: BinaryNode) => {
      if (!node.attrs.id) return;
      const child = getBinaryNodeChild(node, "error");
      const code = node.attrs.error ?? (child ? (child.attrs.code ?? "") : null);
      seen.set(node.attrs.id, code === null ? "aangenomen" : /^4\d\d$/.test(code) ? "geweigerd" : "onzeker");
      wake?.();
    };
    ws.on("CB:ack,class:message", onAck);
    return {
      answer: async (id, waitMs) => {
        const until = Date.now() + waitMs;
        while (!seen.has(id) && Date.now() < until) {
          await new Promise<void>((done) => {
            const t = setTimeout(done, until - Date.now());
            wake = () => (clearTimeout(t), done());
          });
        }
        return seen.get(id) ?? "onzeker";
      },
      stop: () => void ws.off("CB:ack,class:message", onAck),
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pairing) this.pairing.reject(new Error("server stopt"));
    try {
      await this.sock?.disconnect();
    } catch {
      /* closing anyway */
    }
    this.closeAuth?.();
  }

  get isStopped(): boolean {
    return this.stopped;
  }
}
