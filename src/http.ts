import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { Config } from "./config.ts";
import type { ImportArgs } from "./import-chat.ts";
import type { Logger } from "./log.ts";
import type { VaultStatus } from "./runtime.ts";
import { VaultError, type Challenge } from "./vault.ts";

const MAX_BODY = 1024 * 1024;

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

export function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  // Compare fixed-length digests so neither length nor content leaks through timing.
  return timingSafeEqual(digest(m[1]!), digest(token));
}

export function hostAllowed(hostHeader: string | undefined, allowed: string[]): boolean {
  if (!allowed.length) return true;
  if (!hostHeader) return false;
  const host = hostHeader.toLowerCase().replace(/:\d+$/, "");
  return allowed.includes(host);
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  if (!size) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

/**
 * Streamable HTTP, stateless: every POST gets its own MCP server and transport, all sharing
 * the one WhatsApp connection. Bifrost sends the bearer token; nothing else may call /mcp.
 */
/** What the gate in front of this server uses to open and close the vault (see runtime.ts). */
export type VaultApi = {
  status(): VaultStatus;
  challenge(holder?: "phone" | "recovery", long?: boolean): Challenge;
  unlock(cid: string, reply: unknown): Promise<VaultStatus>;
  activate(cid: string, reply: unknown): Promise<VaultStatus>;
  deactivate(cid: string, reply: unknown): Promise<VaultStatus>;
  lock(reason?: string): boolean;
  importChat(args: ImportArgs): Record<string, unknown>;
};

/**
 * /vault/*: internal network only, like everything here, and without the bearer token on purpose.
 * The gate has no token of this server, and nothing here needs one: a status and a challenge hold no
 * secret, an unlock only works with an answer that the phone (or the recovery key) made for that one
 * challenge, and a lock can only close.
 */
async function vaultRoute(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, vault: VaultApi, log: Logger): Promise<void> {
  try {
    if (req.method === "GET" && pathname === "/vault/status") {
      send(res, 200, vault.status());
    } else if (req.method === "POST" && pathname === "/vault/challenge") {
      const body = ((await readJson(req)) ?? {}) as { holder?: string; long?: boolean };
      send(res, 200, vault.challenge(body.holder === "recovery" ? "recovery" : "phone", body.long === true));
    } else if (req.method === "POST" && pathname === "/vault/unlock") {
      const body = ((await readJson(req)) ?? {}) as { cid?: string; reply?: unknown };
      send(res, 200, { ok: true, ...(await vault.unlock(String(body.cid ?? ""), body.reply)) });
    } else if (req.method === "POST" && (pathname === "/vault/activate" || pathname === "/vault/deactivate")) {
      const body = ((await readJson(req)) ?? {}) as { cid?: string; reply?: unknown };
      const cid = String(body.cid ?? "");
      send(res, 200, { ok: true, ...(await (pathname === "/vault/activate" ? vault.activate(cid, body.reply) : vault.deactivate(cid, body.reply))) });
    } else if (req.method === "POST" && pathname === "/vault/import") {
      const b = ((await readJson(req)) ?? {}) as Partial<ImportArgs>;
      if (!b.dir || !b.chat || !b.names) throw new VaultError("dir, chat en names zijn nodig");
      send(res, 200, vault.importChat({ dir: String(b.dir), chat: String(b.chat), names: String(b.names), dry: Boolean(b.dry), voiceMax: b.voiceMax === undefined ? undefined : String(b.voiceMax) }));
    } else if (req.method === "POST" && pathname === "/vault/lock") {
      send(res, 200, { ok: true, locked: vault.lock("asked over http"), ...vault.status() });
    } else {
      send(res, 404, { error: "not found" });
    }
  } catch (err) {
    if (err instanceof VaultError) {
      log.warn({ path: pathname }, "vault request refused");
      send(res, 400, { ok: false, error: err.message });
      return;
    }
    const status = (err as { status?: number }).status;
    log.error({ path: pathname, err: (err as Error).message }, "vault request failed");
    // An import reports what is wrong with the export (a missing file, too many voice messages).
    send(res, status ?? 500, { ok: false, error: status || pathname === "/vault/import" ? (err as Error).message : "internal error" });
  }
}

export function startHttp(
  cfg: Config,
  log: Logger,
  makeServer: () => McpServer,
  health: () => { state: string; silentMinutes: number | null; silenceAlarm: boolean; vault?: VaultStatus },
  vault?: VaultApi,
  groep?: { token: string; makeServer: () => McpServer } | null,
): http.Server {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") {
      // Internal network only; no names or numbers here. Used by the Docker healthcheck and
      // the gateway's maintenance check (state verbonden, silence alarm).
      const h = health();
      send(res, 200, {
        ok: true,
        whatsapp: h.state,
        stil_minuten: h.silentMinutes,
        stil_alarm: h.silenceAlarm,
        ...(h.vault && h.vault.vault !== "geen" ? { kluis: h.vault.vault, kluis_open: h.vault.open, kluis_wachtend: h.vault.wachtend } : {}),
      });
      return;
    }
    // The group of the agents: an endpoint of its own, with a token that opens nothing else.
    const ep = url.pathname === "/mcp" ? { token: cfg.token, makeServer } : url.pathname === "/groep/mcp" ? groep : null;
    if (!ep && !(vault && url.pathname.startsWith("/vault/"))) {
      send(res, 404, { error: "not found" });
      return;
    }
    if (!hostAllowed(req.headers.host, cfg.allowedHosts)) {
      send(res, 403, { error: "host not allowed" });
      return;
    }
    // An import writes into the database: unlike the other vault routes it needs the token.
    if (vault && url.pathname === "/vault/import" && !tokenMatches(req.headers.authorization, cfg.token)) {
      log.warn({ path: url.pathname }, "unauthorized request");
      send(res, 401, { error: "unauthorized" });
      return;
    }
    if (vault && url.pathname.startsWith("/vault/")) {
      await vaultRoute(req, res, url.pathname, vault, log);
      return;
    }
    if (!ep || !tokenMatches(req.headers.authorization, ep.token)) {
      log.warn({ path: url.pathname }, "unauthorized request");
      send(res, 401, { error: "unauthorized" });
      return;
    }
    if (req.method !== "POST") {
      // Stateless: no server-initiated stream and no sessions to delete.
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    let body: unknown;
    try {
      body = await readJson(req);
    } catch (err) {
      send(res, (err as { status?: number }).status ?? 400, { error: (err as Error).message });
      return;
    }
    const mcp = ep.makeServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      log.error({ err: (err as Error).message }, "mcp request failed");
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    }
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;
  server.listen(cfg.port, cfg.bindHost, () => log.info({ port: cfg.port }, "http listening"));
  return server;
}
