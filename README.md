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

- **Handled chats:** `chat_afhandelen` marks one chat read and archives it, or undoes that. See below.

## Tools

Read: `status`, `chats`, `berichten`, `zoek_berichten`, `bericht_context`, `zoek_contacten`, `groep_info`, `media_ophalen`.
Changing a chat: `chat_afhandelen`. Pairing: `koppelen`. Sending: `stuur_bericht`, `akkoord_geven`, `akkoord_intrekken`, `akkoord_status`.

## Approval through the akkoord service

With `AKKOORD_SLEUTEL` set the server has two more tools, for the `akkoord` service on the gateway and not for an
AI (keep them out of the client's allowlist). That service shows the user one card and asks him once. The
agreement is `deploy/akkoord/CONTRACT.md` in the gateway repository; the code is `src/akkoord.ts`.

- **`akkoord_voorbeeld`** takes one action (`{"actie": "versturen", "gegevens": {...}}`, the arguments of
  `versturen`) and gives the card (chat, members of a group, text, quote, a small version of a photo) and a
  fingerprint. It has a read path of its own: it asks WhatsApp whether the number exists or who is in the group,
  and it sends, stores and marks nothing. A file stays in memory.
- **`akkoord_uitvoeren`** needs a proof: an HMAC over the server name, the time, a nonce, the fingerprint and the
  action. It works once and for two minutes at most. Everything is then read again, and any difference gives
  `gewijzigd`: the own number, the chat, its name, the members, the text, the content, name and kind of the file, the quoted
  message (also an edit of it), `en_daarna` and its end. The send itself is the code of `versturen`, with the same limits and log.
- **`WA_DIRECT_SEND`** holds for this way too: with `eigen` (the default) only the own number, with `uit` nobody.
- **Outcome.** `gedaan` only after WhatsApp accepted the message (its ack, awaited for 30 seconds); a refusal
  (4xx in the ack) is `mislukt` and is taken out of the stored messages again. Any other error after the message was handed over is `onbekend`, and nothing is tried again. The older
  tools do not wait for the ack.
- **Restart.** Used proofs are kept in memory. For the first ten seconds after a start new proofs are refused too, so
  that one from before the start can never count twice.
- **`AKKOORD_ALLEEN=true`** shuts `versturen`, `stuur_bericht` and `akkoord_geven`. `versturen_vrij`,
  `versturen_met_tegoed` and `chat_afhandelen` stay as they are.
- **Photos** are made smaller with sharp, installed as `sharp-voorbeeld`: under its own name Baileys would find it and
  start to send thumbnails along.

| Variable | Default | |
|---|---|---|
| `AKKOORD_SLEUTEL` | (off) | Key shared with the akkoord service, 32+ characters, only for this server |
| `AKKOORD_DOEL` | | Name of this server in the proof (`whatsapp`), required with a key |
| `AKKOORD_ALLEEN` | `false` | `true` shuts the older ways that ask for approval |

## Marking a chat as handled

`chat_afhandelen(chat, laatste_bericht_id, terugdraaien?)` marks one chat read and archives it. With
`terugdraaien: true` it comes out of the archive and is unread again. There is no approval prompt: nothing
is sent or deleted and it can be undone.

- **Nothing disappears unread.** `laatste_bericht_id` must be the newest message of the chat. If a newer one
  came in, nothing changes and the answer says so. The same holds for a missed call or a message this server
  could not decrypt (until the owner writes something later in that chat on his own device), for ten minutes after a message
  that was delivered late with an earlier time, and while the server is still catching up after a reconnect.
  The check runs again after each of the two changes: if something came in meanwhile, they are put back.
  Both carry the time and id of the last message, so the phone knows how far they reach.
- **No blue ticks.** Both are app-state changes (`markChatAsRead` and `archive`, collection `regular_low`)
  that WhatsApp syncs between the owner's own devices. Blue ticks come from read receipts (`readMessages`),
  which this server never sends. `src/media.test.ts` allows this one `chatModify` call and no other.
- **LID.** The phone files a person's chat under the LID once it has one and ignores an archive change under
  the phone number (tulir/whatsmeow#1301), so the change uses the LID when it is known.
- **Success means WhatsApp accepted it.** The phone sends no confirmation back. After a timeout the change may still have gone through; repeating it is safe.
- **New messages in an archived chat** are stored as always. `chats` lists the chat only with
  `gearchiveerd: true`, unless "Keep chats archived" is off on the phone: then WhatsApp takes the chat out
  of the archive (`nieuw_bericht_haalt_uit_archief` in the answer).
- **Limits.** A reaction, or an edit of a message that was already read, does not count as a newer message. A few messages
  never reach a linked device at all (such as view-once), so the server cannot see those.

## Photos and voice messages

Incoming photos, voice messages, audio files and videos (up to `WA_MEDIA_VIDEO_MAX_MB`, 32 MB, stored only: not transcribed, not returned as media) are downloaded right away (CDN links expire) into `DATA_DIR/media`, mode 0600. When a link has expired (403, 404 or 410) the server asks your own phone to upload the file again (`updateMediaMessage`, the media retry receipt goes to your own account, as WhatsApp Web does) and waits at most 60 seconds for it. Downloading sends no read receipt. Voice messages and audio files are transcribed, in a queue of their own so a slow transcriber never holds up downloads, through any OpenAI-compatible `/audio/transcriptions` endpoint (for example Groq with `whisper-large-v3-turbo`) and the transcription is written to the message text, so it shows up in `berichten` and in search. `media_ophalen` returns a photo as an image, or a voice message as its transcription (plus audio with `audio: true`). Documents (pdf, Word, Excel, ...) up to `WA_MEDIA_DOCUMENT_MAX_MB` (16 MB) are stored on arrival as well; `media_ophalen` returns one as an embedded resource (`blob`, the file name in the uri) up to `WA_MEDIA_DOCUMENT_RETURN_MAX_MB` (10 MB), above that only its details. A document that came in before documents were stored, or while the vault was locked, is not backfilled at start (that could ask the phone for many expired files at once) but downloaded when `media_ophalen` asks for it, through the phone if the link expired. The server never parses a document: the client reads it. Files are removed after `WA_MEDIA_RETENTION_DAYS` or when the message is deleted for everyone, the transcription stays. Failed transcriptions are retried (max 5 attempts). Without `WA_TRANSCRIBE_URL` the files are kept and transcribed once an endpoint is set.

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
| `WA_MEDIA_ENABLED` | `true` | Download photos and voice messages |
| `WA_MEDIA_IMAGE_MAX_MB` / `WA_MEDIA_VOICE_MAX_MB` / `WA_MEDIA_VIDEO_MAX_MB` | `5` / `10` / `32` | Larger files are skipped. At start, messages within the media retention period that have no file yet are fetched from the stored message once the connection is open (and voice transcribed) |
| `WA_MEDIA_DOCUMENT_MAX_MB` / `WA_MEDIA_DOCUMENT_RETURN_MAX_MB` | `16` / `10` | Documents larger than the first are not stored; `media_ophalen` returns a stored document as a file up to the second, above it only its details |
| `WA_MEDIA_RETENTION_DAYS` | `7` | File retention, transcription stays |
| `WA_TRANSCRIBE_URL` | (off) | OpenAI-compatible base URL, like `http://whisper:8000/v1` (a speaches container next to this one) or `https://api.groq.com/openai/v1` |
| `WA_TRANSCRIBE_TOKEN` | | Bearer token for that endpoint |
| `WA_TRANSCRIBE_MODEL` | `whisper-large-v3-turbo` | |
| `WA_TRANSCRIBE_LANGUAGE` | `nl` | Empty for auto-detect |
| `WA_TRANSCRIBE_TIMEOUT_SECONDS` / `WA_TRANSCRIBE_MAX_SECONDS` | `600` / `600` | Longer voice messages are stored, not transcribed. Keep the timeout above the time the endpoint needs for the longest allowed message: a CPU server keeps working after a time-out, so each retry costs the full run again |
| `LOG_LEVEL` / `BAILEYS_LOG_LEVEL` | `info` / `error` | |
| `TZ` | `Europe/Amsterdam` | Times in tool input and output |

## Vault (encrypted at rest)

Without `data/vault.json` the server works as it always did. With one, the messages, the media, the
outgoing files and the login (`auth.db`) can be encrypted and open only for a window after the owner's
phone sent the key. Design and limits: `src/vaultcrypto.ts`, `src/vault.ts`, `src/runtime.ts`.

- **Keys.** A random master key encrypts everything (SQLCipher through `better-sqlite3-multiple-ciphers`
  for the two databases, AES-256-GCM per file). It is never on disk in the clear: `vault.json` holds it
  in two envelopes, one for the phone's vault key (Secure Enclave, Face ID) and one for a recovery key
  kept in a password manager. `state.db` stays plain and holds no content (the instance lock, counters).
- **Modes.** `proef` (practice): nothing is encrypted, but every unlock answer is checked, so the whole
  chain can be proven with the real phone first. `actief`: encrypted, the server starts locked.
- **Locked.** The tools are listed but every call answers that the vault is closed. Once it has been
  opened since the start, the WhatsApp connection stays up while locked: what comes in is sealed to
  `data/inbox.sealed` with a public key (the server cannot read it back) and stored at the next unlock.
  After a restart there is no login until the first unlock, so nothing is received until then; WhatsApp
  keeps those messages for the linked device.
- **Open.** `POST /vault/challenge` gives the question, the holder answers it, `POST /vault/unlock`
  opens for `WA_VAULT_HOURS` (default 4). `GET /vault/status`, `POST /vault/lock`. These routes are for
  mcp-gate on the docker network; they carry no secret and need none, an answer is only worth something
  to this server.
- **By hand** (`node src/vault-cli.ts`, inside the container): `new-recovery-key`, `init` (practice
  mode; the phone's vault key must be signed by its device key), `activate` (encrypts everything),
  `unlock` (break-glass), `deactivate` (decrypts everything, the way back), `lock`, `status`. The
  recovery key is read from stdin only.
- **Imports** (`src/import-chat.ts`) go through the running server when the vault is active, so only
  inside an open window.
- **Backups.** Use `VACUUM INTO` (it stays encrypted); `.backup()` does not work on an encrypted database.
- **What it does not stop.** A copy of the disk in the hands of someone who can also pose as this
  server towards the phone: a locked server has no secret of its own, so whoever holds `vault.json`
  and can deliver a request to the phone can ask the question themselves and gets the key at the
  next approval. A copy alone stays closed. Also: root on the machine during an open window; changed server code that waits
  for the next unlock; whatever a session read while it was open. A key is wiped from memory at lock
  as well as Node allows, which is not a guarantee.
- **Interop.** The phone side is Swift (the Dion app). `src/vault-vectors.json` holds test vectors
  (`node scripts/vault-vectors.mjs`), `node scripts/vault-interop.mjs` compiles the app's
  `VaultCrypto.swift` on a Mac and checks both directions.

| Variable | Default | |
|---|---|---|
| `WA_VAULT_HOURS` | `4` | How long the vault stays open after an unlock |

## One group for the agents

One WhatsApp group can stay open for agents while the vault is locked: `POST /groep/mcp`, with a token of
its own that opens nothing else (`src/groep.ts`). It works without approval per message, so it is narrow:

- Only the group in `WA_GROEP_JID`, and only while it holds the account owner and `WA_GROEP_PERSOON` and
  nobody else. The members are checked before every send. No tool takes a recipient.
- `groep_lezen` (at most 200 messages of 7 days, from memory), `groep_sturen` (text only, starts with a
  robot sign, 5 an hour per thread, 20 an hour, 60 a day, and within `WA_SEND_MAX_PER_HOUR`) and
  `groep_verwerkt` (what happened to an incoming message).
- A new message of the other person posts `{soort, id, sleutel, tijd}` to the webhook, never its text.
  `x-groep-handtekening: sha256=<hex>` is the HMAC of the body. `sleutel` is new for each repeat: a message
  nobody handled comes back after 10 minutes, later hourly, and after a day ends in a `melding`. A
  `melding` also comes when someone else is in the group. For a T3 webhook task: replay key `{{body.sleutel}}`,
  coalesce key `{{body.soort}}`, so a `melding` never disappears into a `bericht`. The `id` of a `melding` starts
  with `vreemd-` (someone else is in the group), `afzender-` (a message of someone who does not belong there) or
  `blijft_liggen-` (messages nobody handled for a day).
- The owner types `agents stop` in the group to stop `groep_sturen`, and `versturen_vrij` to this group, and
  `agents start` to resume. What he approves himself still goes.
- Known gaps, both only when a device asks for a sent message again. Baileys keeps a message in its own memory for
  five minutes and answers a single device from there without asking this server; and while another tool is sending
  to this group, a repeat to the whole group is not checked for members. A normal WhatsApp only asks for a message
  it was sent.
- While someone else is in the group, or the members cannot be checked, nothing is sent again on request, also not
  what the owner sent himself. The receiver then keeps seeing "waiting for this message".
- Texts are never written to disk by this part. `state.db` keeps ids, times and thread ids for 90 days,
  and the ids and times of everything this server sent.
  What this does mean: the running, locked server can read this one group (it always received the messages,
  now it also shows them to who has the token).

All five or none, otherwise the server does not start:

| Variable | Meaning |
|---|---|
| `WA_GROEP_JID` | The group (`...@g.us`) |
| `WA_GROEP_PERSOON` | Phone number of the only other member, digits with country code |
| `WA_GROEP_TOKEN` | Token for `/groep/mcp`, 32+ characters, not `WA_MCP_TOKEN` |
| `WA_GROEP_WEBHOOK_URL` | https address that gets the signal (holds a token, never logged) |
| `WA_GROEP_WEBHOOK_SECRET` | Key for the signature, 32+ characters |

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
