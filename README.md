# WhatsApp MCP (Baileys)

MCP server for one WhatsApp number, built to run behind an MCP gateway (Bifrost): read chats and search
messages freely, send only after the user said yes in the chat. Started as a fork of
[jlucaso1/whatsapp-mcp-ts](https://github.com/jlucaso1/whatsapp-mcp-ts); version 2 is a rewrite on Baileys 7.

## Design

- **Baileys 7.1.1, pinned.** Everything up to 7.0.1 has published security advisories (unsigned server
  certificates accepted, retry receipts that re-send received messages as your own, remote crashes).
- **One number, one process.** A heartbeat lease in the database stops a second process (two connections
  with the same keys kick each other off with code 440). It survives a container restart, unlike a PID file.
- **Auth in SQLite** (`useSqliteAuthState`): atomic writes, no half-written `creds.json`.
- **Socket:** `autoConnect: false` with Baileys' reconnect policy (backoff, stops on logged out, replaced,
  forbidden), `markOnlineOnConnect: false` plus presence `unavailable` after connecting, so the phone keeps
  its notifications (Baileys issue #2553). `getMessage` returns only our own messages (advisory fix).
  `cachedGroupMetadata` from the database, one fetch per group at a time.
- **Pairing code**, no QR: nothing goes to a third-party QR service or into the logs.
- **Messages:** `notify` and `append` both stored, de-duplicated on message id (also across LID and phone
  number). Ephemeral, view-once, document-with-caption and edit wrappers unwrapped. Media without caption
  stored as its kind. Edits, deletes for everyone (text dropped) and reactions applied. Own sent messages
  stored (retry requests and quoting work after a restart).
- **LID and phone number:** mappings from `remoteJidAlt`, `participantAlt`, `lid-mapping.update`, contacts
  and history sync. A chat first seen under a LID is merged into the phone-number chat once the mapping is known.
- **History:** names, chats and LID mappings from the initial sync; no messages from before pairing.
- **Search:** SQLite FTS5 (diacritics folded, every word quoted, prefix match), limits capped at 100,
  LIKE wildcards escaped.
- **Sending:** `stuur_bericht` creates a proposal (`wacht`); `akkoord_geven` with the user's words sends it
  once (atomic claim), within 30 minutes, at most 20 per hour. Unclear outcome (timeout) is `onbekend`, not retried.
- **Privacy:** logs carry ids, counts and lengths only (pino redaction as a second line). Messages older
  than the retention period (90 days) are deleted every 6 hours.
- **Transport:** Streamable HTTP (stateless, JSON responses) on `/mcp` with a bearer token and a Host
  allowlist; `/healthz` without auth.

## Tools

Read: `status`, `chats`, `berichten`, `zoek_berichten`, `bericht_context`, `zoek_contacten`, `groep_info`.
Pairing: `koppelen`. Sending: `stuur_bericht`, `akkoord_geven`, `akkoord_intrekken`, `akkoord_status`.

## Configuration

| Variable | Default | |
|---|---|---|
| `WA_MCP_TOKEN` | (required, 32+ chars) | Bearer token the gateway sends |
| `WA_MCP_HOSTS` | (any) | Allowed Host headers, comma separated |
| `WA_OWN_NUMBER` | | Number for `koppelen`, like `31612345678` |
| `DATA_DIR` | `./data` | `whatsapp.db` and `auth.db` |
| `PORT` / `BIND_HOST` | `47830` / `0.0.0.0` | |
| `WA_RETENTION_DAYS` | `90` | |
| `WA_SEND_MAX_PER_HOUR` | `20` | |
| `WA_APPROVAL_TTL_MINUTES` | `30` | |
| `WA_PRESENCE_UNAVAILABLE` | `true` | Set presence unavailable after connecting |
| `WA_SILENCE_ALARM_MINUTES` | `360` | `status` warns when nothing arrived this long |
| `LOG_LEVEL` / `BAILEYS_LOG_LEVEL` | `info` / `error` | |
| `TZ` | `Europe/Amsterdam` | Times in tool input and output |

## Development

Node 22.18+ (runs the TypeScript directly).

```bash
npm install
npm test
npm run typecheck
WA_MCP_TOKEN=$(openssl rand -hex 32) DATA_DIR=./data npm start
```

Docker: `docker build -t local/whatsapp-mcp:2 .` The image runs as `node` with `/data` as its only
writable path.
