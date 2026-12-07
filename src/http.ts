import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";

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
export function startHttp(
  cfg: Config,
  log: Logger,
  makeServer: () => McpServer,
  health: () => { state: string; silentMinutes: number | null; silenceAlarm: boolean },
): http.Server {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") {
      // Internal network only; no names or numbers here. Used by the Docker healthcheck and
      // the gateway's maintenance check (state verbonden, silence alarm).
      const h = health();
      send(res, 200, { ok: true, whatsapp: h.state, stil_minuten: h.silentMinutes, stil_alarm: h.silenceAlarm });
      return;
    }
    if (url.pathname !== "/mcp") {
      send(res, 404, { error: "not found" });
      return;
    }
    if (!hostAllowed(req.headers.host, cfg.allowedHosts)) {
      send(res, 403, { error: "host not allowed" });
      return;
    }
    if (!tokenMatches(req.headers.authorization, cfg.token)) {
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
    const mcp = makeServer();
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
