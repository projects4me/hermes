# collab — Projects4Me Docs collab server

A [Hocuspocus](https://tiptap.dev/docs/hocuspocus) server that lets several browsers edit one Projects4Me doc
together. It holds each doc's Yjs document and awareness in memory, syncs them between the connected clients and
saves the document to Gaia. It is a separate process from the Hermes relay, with its own `package.json`,
Dockerfile and compose service, and shares no code with it (ADR D-022 in `../docs/architecture/decisions.md`).

## Contract

- **Document name:** `doc:<docId>`, where `docId` is a Gaia `Doc` id. Any other name is refused.
- **Token:** the client sends the user's Gaia OAuth access token as the Hocuspocus token.
- **Editor content:** the Y.XmlFragment `default` of the Y.Doc (Tiptap Collaboration's default field). Other
  shared types, such as a review `notes` map and the `blockAuthors` map, are saved with the state but not rendered.

## Access

On connect the server calls Gaia with the client's token:

1. `GET /api/v1/user/me?include=aclPermissions`. A token Gaia refuses, or a user whose `doc.get` is denied, is
   refused.
2. `GET /api/v1/doc/<docId>`. A 401, 403 or 404 is refused.

The connection is **read-only** when the user's `doc.update` is denied or the doc is `locked`. The server drops
updates from read-only connections.

A permission is resolved as in Gaia's default permissive mode (Gaia rbac D-014; ADR D-032):

- `aclPermissions` lists only the rows stored for the user's roles; Gaia leaves `included` out when there are none.
- An explicit row decides: `1`, `2` or `true` allows, anything else denies. With rows from several roles, any
  allowing row allows, as Gaia combines them.
- An entity with no row is allowed, as Gaia's permissive default does. Gaia's restrictive mode (missing rows deny)
  is not followed yet.
- A `user/me` body without a user id, or with an `included` that is present but not a list (`null` included),
  allows nothing.
- Gaia stays the authority: the server reads the doc with the user's token and saves with a writer's own token, so
  Gaia enforces every read and write.

When a browser sends an `Origin` header, it must be in `COLLAB_ALLOWED_ORIGINS` (when that list is set); otherwise
the WebSocket upgrade is refused with 403. Clients that send no `Origin` (not browsers) are let through to the
token check.

### Access changes while connected (ADR D-023)

Gaia tells the server when a doc's access changed. The server's HTTP routes (all under `/internal/`) are declared
in `src/http/routes.js`; each route's handler has its own module in `src/http/`.

```
POST /internal/docs/<docId>/access
X-Collab-Secret: <COLLAB_SECRET>
Content-Type: application/json

{"reason": "locked" | "unlocked" | "deleted" | "access"}
```

| Answer | When |
|---|---|
| `202` | Accepted; the re-check runs after the answer. |
| `400` | The body is not JSON or `reason` is not one of the four. |
| `413` | The body is over 4 KB. |
| `401` | The secret is missing or wrong (compared in constant time). |
| `404` / `405` | Another `/internal/` path / not `POST`. |

For every connection to `doc:<docId>` the server runs the connect checks again with that connection's own token,
one re-check of a doc at a time, and applies the answer:

- **Still allowed:** the connection becomes read-only or editable from Gaia's answer. When that changes, the
  client gets an `access` message. The server's writer tokens follow (a read-only connection's token no longer
  saves).
- **Refused** (401, 403 or 404, for example a token that has expired since connect): the connection is closed.
  With reason `deleted` the client first gets a `deleted` message.
- **Gaia unreachable or erroring:** the failure is logged. After `locked`, `deleted` or `access` the connection
  becomes read-only (fail closed) until a later call or a reconnect; after `unlocked` it keeps its access.
- **Gone:** a connection that closed while Gaia was answering is left alone.

Only Gaia's answer counts: the `reason` sent to the endpoint is passed on to clients but changes nothing by itself.

## Client messages (contract with Prometheus)

Stateless Hocuspocus messages (`onStateless`), each a JSON string:

| Message | Meaning |
|---|---|
| `{"type": "schema", "version": 2}` | Sent to every client when it connects: the editor schema version the server holds the doc in (see Schema). An editor whose Deltos version differs should open the doc read-only and ask the user to reload. |
| `{"type": "access", "readOnly": true, "reason": "locked"}` | This connection's access changed. `reason` is the one Gaia sent (`locked`, `unlocked`, `deleted` or `access`). From `readOnly: true` on, the server drops this client's updates. |
| `{"type": "deleted"}` | The doc was deleted; the connection is closed right after. |
| `{"type": "unsaved", "since": "2026-11-16T12:00:00.000Z"}` | Saving to Gaia has failed since `since`, for over 2 minutes. Also sent to clients that join while it lasts. |
| `{"type": "saved"}` | Gaia took the changes again after an `unsaved`. |
| `{"type": "suggestion.refused", "id": "s_…"}` | The server undid this connection's update because it removed an owner-only suggestion made for someone else (contract §2.3, D-039). The suggestion is back in the doc; only its `actedFor` may decide it. |
| `{"type": "restored", "versionId": "<id>", "by": "<user id>"}` | The doc was restored to version `versionId` by that user (`by` is null if the server has no user id for the requester; see `restore` below). Sent to every client of the doc, the requester too. |

The server does not take back updates it dropped while a connection was read-only, and the client does not send
them again. A client that changed its document while read-only should reload the doc (a new Y.Doc) before
editing again.

### Messages from the client

Stateless messages the client sends (`provider.sendStateless(JSON.stringify(...))`). A router
(`src/stateless-router.js`) parses them and hands each to the handler of its `type`; handlers of one doc run one
after the other. Anything that is not JSON, not an object with a string `type`, or of an unknown type is ignored
(an unknown type is logged, the type only).

| Message | Reply |
|---|---|
| `{"type": "version.name", "name": "Draft 1"}` | `{"type": "version.named", "versionId": "<id>"}` or `{"type": "version.failed", "code": "<code>"}` |
| `{"type": "restore", "versionId": "<id>", "ref": "<client-made id>"}` | `{"type": "restore.result", "ref": "…", "ok": true, "versionId": "<restore version id or null>"}` or `{"type": "restore.result", "ref": "…", "ok": false, "code": "<code>"}` |
| `{"type": "decision.reason", "suggestionId": "s_…", "reason": "…"}` | None. Taken (trimmed, 1 to 500 characters) once, for a suggestion this connection rejected in the last 60 s: the agent gets a second `suggestion` frame with `reason` and Gaia's decision row gets it (`PATCH`, the person's token). Anything else is ignored; the reason text is never logged (`src/handlers/decision-reason.js`). |

`version.name` takes a named version of the doc now, even if nothing changed, with the requester's token (so the
requester is the author). `name` is trimmed and must be 1 to 200 characters. Failure codes:

| Code | Meaning |
|---|---|
| `invalid` | `name` is missing, not a string, empty after trim or over 200 characters. |
| `forbidden` | The requester may not update the doc (`doc.update` denied, or a read-only connection). |
| `doc_locked` | The doc is locked. |
| `failed` | Gaia refused or is down. Nothing is retried in the background; the person can ask again. |

A successful named version is also the new "last version" baseline of auto versions.

`restore` (contract §3.2) restores the doc to one of its versions without disconnecting anyone. The server reads the
version with the requester's token, takes an `auto` version first if the doc changed since its last version (so the
restore can be undone), then applies the version's editor content to the live `default` fragment as a minimal diff
(y-prosemirror's fragment update, `src/fragment-restore.js`) in one Yjs transaction with origin `restore`.
Unchanged blocks keep their Yjs items and block ids, so clients keep their cursor where its text survives and their
undo history, and see the restore as one edit; `meta` and other shared types are not restored. The content save
picks it up like any change. Then it takes a `restore` version (`restoredFromId` = the restored version) with the
requester's token; if Gaia does not take it, the reply has `versionId: null` and the version is retried in the
background like an auto version (writer tokens, back-off; only the latest restore of a doc). `ref` is echoed when
it is a string of at most 200 characters, else `null`. Restores of one doc run one after the other. Failure codes:

| Code | Meaning |
|---|---|
| `forbidden` | The requester may not update the doc (`doc.update` denied, or a read-only connection). |
| `doc_locked` | The doc is locked (also when it was locked while the restore ran). |
| `not_found` | `versionId` is missing, not a string, unknown to Gaia for this token, or a version of another doc. |
| `schema_version` | The version was written by a newer editor schema than the server's. An older one is migrated first. |
| `failed` | Gaia could not be read, the version before the restore could not be saved (nothing is restored), or the version's content could not be applied. |

Close codes:

| Code | Reason | Client |
|---|---|---|
| `4401` | `doc deleted` | The doc is gone. The Hocuspocus provider does not reconnect. |
| `4401` | `access lost` | Gaia no longer lets this token open the doc. The provider does not reconnect; reconnect with a fresh token if the user should still have access. |
| `1009` | `update too large` | A message was larger than `COLLAB_MAX_UPDATE_BYTES`. The provider does not reconnect. |
| `4429` | `too many updates` | More messages than `COLLAB_MAX_UPDATES_PER_SECOND`: document and awareness updates count, sync requests do not (token bucket, burst of the same size). The provider reconnects. |
| `4409` | `schema too new` | The stored doc was written by a newer schema than the server's (see Schema); nothing is synced. The Hocuspocus provider 2.15 reconnects on this code by itself, so the client must stop it: call `disconnect()` on the `HocuspocusProviderWebsocket` from its `onClose` option, which runs before the provider's own close handling. |

## Persistence

Gaia's `Doccontent` resource is the only storage (Gaia Docs D-002 to D-004). The server writes with the token of
a connected user who has write access (Gaia Docs D-003); when Gaia refuses that token (401 or 403) it tries the
next writer, and the last writer who left is kept so the final save still has a token.

- **Load:** when the first client opens a doc, `GET /api/v1/doccontent?query=((Doccontent.docId : <docId>))` and
  the base64 `state` is applied, after the schema check (see Schema). A doc without content starts empty.
- **Save:** about 2 s after a change (at most 10 s while changes keep coming), the state is encoded and the row is
  created (`POST /api/v1/doccontent`) or updated (`PATCH /api/v1/doccontent/<id>`) with `state` and `byteSize`
  (the length of the base64 state, which is how Gaia computes it).
- **Html and plain text:** after about 30 s without changes, and when the last client leaves, `html` and
  `plainText` are written too, rendered from the editor fragment with the Deltos schema.
- **Retry:** a failed save is retried after 1 s, 2 s, 5 s, 10 s and then every 30 s while the doc is in memory,
  and a new change saves at once as usual. When saves have failed for 2 minutes the clients get `unsaved`, and
  `saved` once a save goes through.
- **Unload:** once it has been saved and nobody is connected, the doc is dropped from memory. A save that fails
  (Gaia down, or no writer token accepted) is logged and never stops the server; the save before unloading is
  retried twice (after 1 s and 5 s) unless someone reconnects, and a doc Gaia still refuses is unloaded with an
  error log saying its last edits were not taken.
- **Tokens:** writer tokens are the ones sent at connect; the server does not refresh them, so a writer whose
  token expires while connected is skipped (401) in favour of another writer.

Tokens and document content are never logged; log lines carry the doc id and Gaia status codes only.

## Versions (ADR D-028)

The server keeps a history of each doc in Gaia (contract §3.1). A version is a full snapshot of the doc
(`Y.encodeStateAsUpdate`, base64): the server creates a `Docversionstate` (`state`, `byteSize`) and then the
`Docversion` that lists it (`kind`, `schemaVersion` from Deltos), with a writer token and the same writer rotation as
content saves. Versions of one doc are taken one after the other.

- **Auto versions:** after `COLLAB_VERSION_IDLE_MS` (5 minutes by default) without changes, and when the last client
  leaves (or before the doc is unloaded), but only if the doc changed since its last version and it is not locked.
- **"Changed"** means changed since the last version taken in this session; the baseline at load is the loaded
  state. Edits of an earlier session whose auto version was never saved (for example the server stopped first) get
  no version of their own: they are in the next version taken after a new change. This is an accepted MVP gap.
- **Failures:** a failed auto version is logged (doc name and Gaia status only) and retried with the same back-off
  as content saves while the doc is in memory; it never blocks editing or the content save. The version taken
  before unloading is tried once.
- **Named versions** are taken on request (`version.name`, see Client messages).
- **Restore versions** are taken right after a restore (`restore`, see Client messages).
- **Checkpoint versions** are taken when an agent session opens, before `ready` (see Agent sessions), unless the doc
  is unchanged since the last version taken in this session, which is then reused. Thinning is Gaia's.

## Schema (Deltos)

The schema and the html/plain-text rendering come from the shared package Deltos (`projects4me/deltos`, pinned
to a tag in `package.json`), which the Prometheus Docs editor uses too (Tiptap 2):

- StarterKit (history off: undo is Collaboration's), Underline, Link, Table, TableRow, TableHeader, TableCell,
  TaskList, TaskItem (nested).
- Marks `suggestionInsert` and `suggestionDelete`, with attributes `id`, `source`, `authorId`, `actedFor`,
  `requestId`, `reason`, `createdAt`. They render as `<ins data-suggestion-id="…">` and
  `<del data-suggestion-id="…">`; the other attributes render as `data-suggestion-<name in lower case>`.
- Block ids (`blockId`, rendered as `data-block-id`) on every block, and the `proposedBlock` node (contract §2.1,
  §2.3).

**Version.** The state stores its schema version in the Y.Map `meta`, key `schemaVersion`; a state without it is
version 0. Deltos' `SCHEMA_VERSION` (today 2) is the server's. When a doc with stored content is loaded
(`src/schema-gate.js`, contract §2.4):

- **Lower:** Deltos' migrations run in order on the stored state, in one Yjs transaction, before any client syncs
  (0 → 1: every block gets a unique block id, a duplicate id gets a new one; 1 → 2: a `mermaid` code block becomes a `diagram` block), and the version is set. The migrated
  doc is saved once (state only) with the opening user's token, or, when a reader opened it, as soon as a writer
  connects. Loading it again changes and saves nothing.
- **Higher:** none of the state reaches the doc. Every client of the doc is closed with `4409 schema too new`,
  and nothing is saved, then or when the doc is unloaded. The doc is checked again on its next load.
- **Equal:** loaded as is.
- A doc without stored content is not migrated; its first save carries no version, and its next load migrates
  it.

The log line says the doc name and the versions only. A schema change that changes what is stored raises the
version and ships its migration in Deltos; the collab server and Prometheus take the new tag together.

## Agent sessions (ADR D-027)

An agent (Clio in Ares) works on a doc through **intents**, never as a Yjs peer: a WebSocket on the same port at
path **`/intents`**, one JSON text frame per message. The full contract is
[`docs/agent-intents-contract.md`](docs/agent-intents-contract.md) Part 1; built so far: §1.1 to §1.4, `propose`, `note` and `stop`
(§1.5), the change feed (§1.7), attribution (§1.8), the errors of §1.9, and the checkpoint version of §3.1.

- **Connection.** A request carrying an `Origin` header is refused with 403, so a browser never opens an agent
  session. Binary frames close the socket with `4400`; a frame over `COLLAB_AGENT_MAX_FRAME_BYTES` with `1009`.
- **While connected.** When Gaia calls `POST /internal/docs/<docId>/access`, each agent session on the doc is
  re-checked with its own token (hello steps 1 to 3): a refusal, a locked or deleted doc or a closed request sends
  `stopped` (`access_lost`, `locked`, `deleted`, `request_closed`) and closes (`4403`; `1000` for `deleted`). When the
  last person with write access leaves, open streams end (`lease.ended`, reason `no_writer`) and the session stays
  open, read-only: `propose`, `stream.start` and `note` answer `no_writer` until a writer returns. When the doc
  unloads (no one is connected), its sessions end with `stopped` `unloaded` and close `1000` (D-033).
- **`hello`** must be the first frame, within 5 s (else `unauthenticated`, close `4401 hello timeout`):
  `{"type": "hello", "protocolVersion": 1, "schemaVersion": 2, "docId": "…", "requestId": "<Docassist id>", "token": "…"}`.
  The token is the agent user's own Gaia token, in the frame and never in the URL; it is never logged.
- **Checks, in order.** With the agent's token: `GET user/me?include=aclPermissions` (valid token, else
  `unauthenticated`; `doc.get` not denied, else `forbidden`), `GET doc/<docId>` (readable, else `forbidden`; not locked,
  else `doc_locked`), `GET docassist/<requestId>` (same doc, `agentUserId` = this agent user, not `done`,
  `failed` or `cancelled`, else `request_mismatch`). Then in the server: `protocolVersion` 1 and the Deltos
  `schemaVersion` (`protocol_version` / `schema_version`), a person with write access connected to the doc
  (`no_writer`), and fewer than `COLLAB_AGENT_SESSIONS_PER_DOC` sessions on the doc and none for the request
  (`too_many_sessions`).
- **Observe sessions** (contract §1.12, D-036): a `hello` with `observe: true` and no `requestId` skips the
  Docassist check, needs the doc's `aiMode` to be `mine` or `everywhere` (`ai_mode`), the doc loaded and no other
  observe session of the agent user on the doc; it takes no checkpoint, does not count toward
  `COLLAB_AGENT_SESSIONS_PER_DOC`, gets `ready` with `observe: true` and the feed only, and every message but
  `stop` is refused `read_only`. It ends with `stopped` `ai_mode` when a re-check (on an access change or every
  5 minutes) reads another mode.
- **Refusals** are an `error` frame without `ref`, then a close: `4400` bad message, `4401` authentication,
  `4403` access, `request_mismatch`, `doc_locked` and `no_writer`, `4409` versions, `4429` session limits, `4503`
  `checkpoint_failed`, `1011` Gaia unreachable (`internal`).
- **Checkpoint.** Before `ready` the server takes a `checkpoint` version (with the request's id) using a
  connected writer's token, or reuses the last version taken in this session if the doc has not changed since. A
  checkpoint that cannot be saved refuses the session (`checkpoint_failed`).
- **`ready`** `{sessionId, actedFor, checkpointVersionId, limits}`, where `actedFor` is the Docassist
  `requestedBy`, then a **`snapshot`** (`seq` 0): the doc view of `src/intents/doc-view.js` (contract §1.4): the
  accepted blocks in order, the pending `suggestions` and the `notes`.
- **Requests.** Every later message carries a `ref` (unique in the session) and gets exactly one `ok` or `error`
  with that `ref`. A frame without a valid `ref` gets an `error` without one. Message types are a handler table in
  `src/collab-server.js` (`src/intents/handlers/`): `stop`, `propose`, `note`, `lease`, `lease.release` and
  `stream.start|update|end|cancel`. A handler whose answer comes later (`stream.update`) replies through
  `control.defer()`, so it does not hold up the session's next messages.
- **Writes** (`propose`, `note`, `lease`, `stream.start`, contract §1.4, §1.5, §1.8) are refused with `no_writer` while no person with
  write access is connected, then checked in the contract's order, answering the first failure only: shape and
  limits (`bad_message`, `too_large`), every target in the read set (`bad_message`), read-set hashes (`stale`,
  `details.changed`), targets exist (`unknown_block`) and offsets or block ranges fit the doc (`bad_message`),
  content valid in the Deltos schema without ids, suggestion marks or proposed blocks (`invalid_content`), no
  target inside a pending suggestion (`conflict`, `details.suggestionId`), no target leased by another agent session
  (`lease_conflict`, `details.heldBy`), pending limits (`too_many_pending`). The shared checks are
  `src/intents/write-checks.js`.
- **`propose`** applies all its changes in one Yjs transaction with origin `agent:<sessionId>`, or none:
  `insertBlocks` and `deleteBlocks` as one proposed block, `replaceBlocks` as a delete and an insert proposed block
  with one suggestion id, `replaceText` as `suggestionDelete` on the range and `suggestionInsert` after it (a
  textblock that takes suggestion marks, so not a code block). Each change gets its own id (`s_` + 12 characters);
  `ok` answers `suggestionIds` in change order and `blockIds`, the proposed blocks made. Every mark and proposed
  block carries the §1.8 attribution (`authorId` the agent user, `actedFor`, `requestId`, `reason`, `createdAt`).
  One block takes one change per message (`bad_message` otherwise).
- **`note`** adds a Y.Map to the `notes` map, keyed by a new id (`n_` + 12 characters, answered as `ok.noteId`),
  with the fields of §1.5. While a doc is loaded, an open note whose block leaves the doc becomes `orphaned`
  (`src/intents/note-orphans.js`, transaction origin `notes`).
- **Block authors** (contract §1.7, D-037). While a doc is loaded, every update of a person's connection (with a
  user id) adds that person to the authors of the blocks it touched, in the Y.Map `blockAuthors` (block id → user
  ids in first-write order; `src/intents/block-authors.js`, transaction origin `authors`). Agents, restores and the
  server's own transactions add no one. The feed's blocks carry `authors`; `changes` upserts also carry `by`.
- **Leases** (contract §1.6, `src/intents/lease-book.js`, shared by every session; `lease-watcher.js` per
  session). `lease` answers `leaseId` and `editsLeft` (`COLLAB_LEASE_EDITS`); at most `COLLAB_AGENT_MAX_LEASES`
  per session. After every Yjs update the session's leases are judged (`lease-edits.js`): an update from a
  person's connection (with a user id) that changes the accepted-view hash of a leased block counts one edit,
  once per update; agent and server transactions and suggestion decisions (an update that removes a pending
  suggestion id) do not count. A lease ends, with `{"type": "lease.ended", "leaseId", "reason"}`, on
  `lease.release` (`released`), after the edit count (`edits`), when none of its blocks is left (`deleted`), when
  a restore removes one of them (`restored`) and when the session ends (`stopped`).
- **Streams** (contract §1.5, `src/intents/session-streams.js`, `stream-content.js`). `stream.start` inserts a
  proposed block (op `insert`, `streaming: true`, one empty paragraph) after `after`, leases it and answers
  `suggestionIds`, `blockIds` and `leaseId`; at most `COLLAB_AGENT_MAX_STREAMS` open, and a `streamId` is used
  once per session. `stream.update` replaces the block's content (an empty list: one empty paragraph); a stream is
  written at most once per `COLLAB_STREAM_APPLY_MS`: a sooner update waits for the end of the interval and is
  answered then, and when a newer one arrives first the waiting one is answered `ok` with `coalesced: true`.
  `stream.end` writes the final content (without `content`: the waiting update, if any) with `streaming: false`
  and answers `removed: false`; a stream ended with `content: []`, or without any content ever sent, is removed
  (`removed: true`). `stream.end` and `stream.cancel` free the stream's lease without `lease.ended`. A stream is
  removed by `stream.cancel`, its lease ending for any reason but `released` (a person rejecting the block ends it
  as `deleted`), and the session's end; a waiting update is then answered `not_found`, as is every later message
  for the stream. Stream writes have the session's origin, so they are never read as a person's decision; a
  stream the server removes is reported `expired` (below).
- **Suggestion outcomes** (contract §1.7, §2.3, ADR D-034; `src/intents/decision-watcher.js`). After each Yjs
  update the session's suggestion ids that left the doc are judged (`suggestion-decisions.js`): by a person's
  connection `accepted` or `rejected`; by the session's own transactions `expired` (`by: null`); by a restore
  `rejected` for the requester. A person's accept is held until that connection's next update, or 1 s: when that
  update changes a block the accepted content is in (`implicit-accept.js`) it is `edited`. Each outcome goes to
  the agent as `{"type": "suggestion", "id", "state", "by"}` and to Gaia (`decision-recorder.js`,
  `POST /api/v1/docassistdecision` with the deciding person's token, a writer's for `expired` and restores); a
  duplicate is ignored, a failure logged (ids and status) and not retried.
- **`stop`** `{"type": "stop", "ref": "…", "reason": "done|cancelled|failed"}`: `ok`, then
  `lease.ended` (`stopped`) for each lease left, `{"type": "stopped", "reason": …}` and close `1000`; open streams
  are removed. Closing the socket without `stop` ends the session as
  `disconnected`. Either way the session's slot is freed.
- **Logs** name session ids, request ids, doc names, message types and error codes only: never a token or a frame.

Not built yet: the message rate limit (`rate_limited`, including `maxStreamUpdatesPerSecond`), the no-writer
read-only mode and the access re-check of agent sessions (ah-5323).

## Content writes from API clients (ADR D-041)

An API client (a person's tool, or an agent such as gaia-mcp) writes doc content through this server, never by
writing `Doccontent` itself (Gaia Docs D-017). The write is the caller's own edit, not a suggestion: no Docassist
row, no review.

```
PUT /api/docs/<docId>/content
Authorization: Bearer <the caller's Gaia access token>
Content-Type: application/json

{"format": "markdown" | "html", "content": "<text>", "mode": "replace" | "append"}
```

All three fields are required. The handler is `src/http/content-write.js`; the write itself is
`src/content-write/content-writer.js`.

**Access** is checked like a person's connection (see Access), with the caller's token: `user/me` (`doc.get`) and
`GET /api/v1/doc/<docId>`, then `doccontent.update` must be allowed and the doc not locked. A doc that gets locked
while the write waits on Gaia is refused too.

**Conversion.** Markdown is rendered to HTML by markdown-it (CommonMark with tables and strikethrough; raw HTML in
Markdown is escaped, not kept). The HTML is read into the deltos schema the way the editor reads a paste: what the
schema has no place for (unknown tags, `javascript:` links) is left out. A ` ```mermaid ` fence becomes a diagram
block (schema v2); any other fence a code block with its language. Block ids are normalized as the editor does:
a block keeps a `data-block-id` it brings unless an earlier block has it; blocks without one get a new id. On a
replace, a written top-level block without an id takes the id of the doc's block at the same place when both are of
one type, so rewriting a doc keeps its blocks, and what is anchored to them, where it can. Content
with a suggestion mark (`ins`/`del` with `data-suggestion-id`) or a proposed block is refused: only the server writes
those.

**Modes.** `replace` makes the editor content the written content; `append` adds it after the doc's own content (a
doc holding only an empty paragraph is replaced). A replace first takes a `checkpoint` version (no `requestId`) with
the caller's token, unless the doc is unchanged since a version taken since it loaded; if Gaia does not take it,
nothing is written. Edits made while Gaia answers get the checkpoint taken again (up to 3 times); a doc that still
changed is refused with `409 conflict`, since the replace would overwrite edits no version holds. A replace removes the doc's open suggestions with the rest of the content; it is refused when
that would remove an owner-only suggestion made for someone else (D-039).

**Applying.** The server opens the doc through a Hocuspocus direct connection: a doc that is loaded is changed in
place, so open editors see the write at once as a minimal diff (the restore's path, contract §3.2); a doc nobody
has open is loaded (and migrated) first, then unloaded after the save. The change counts as the caller's edit in
the change feed and block authors. It is then saved, with `html` and `plainText` rendered, with the caller's token
only, in the doc's save queue (no other save runs between the change and its save). When Gaia does not take it, the
write's own change is undone (edits others made meanwhile stay) before any other save, so it never reaches Gaia with
another writer's token.

| Answer | When |
|---|---|
| `200` `{"saved": true, "checkpointVersionId": "<id>" \| null}` | Written and saved. `checkpointVersionId` is the replace's checkpoint (or the version it reused); null for an append. |
| `400` `{"error": "invalid", "reason": "…"}` | The body is not a JSON object, or a field is missing or not one of its values. |
| `401` `{"error": "unauthorized"}` | No bearer token, or Gaia refuses it (401) at any step. |
| `403` `{"error": "forbidden", "reason": "…"}` | `doc.get` or `doccontent.update` denied, or Gaia answers 403 to the load, the checkpoint or the save (for example a doc locked in Gaia before the server heard of it). Nothing is written. |
| `404` `{"error": "not_found"}` | Gaia answers 401, 403 or 404 to the doc read. |
| `409` `{"error": "schema_version"}` | The doc was written by a newer editor schema than the server's. |
| `409` `{"error": "conflict", "reason": "…"}` | A replace: the doc kept changing while its checkpoint was taken. Nothing is written; send it again. |
| `409` `{"error": "suggestion_refused", "reason": "…"}` | The write would remove an owner-only suggestion of someone else; it was undone. |
| `413` `{"error": "too_large", "reason": "…"}` | The body is over `COLLAB_MAX_WRITE_BYTES`. |
| `422` `{"error": "invalid_content", "reason": "…"}` | The content does not fit the schema, or carries a suggestion mark or a proposed block. |
| `423` `{"error": "doc_locked"}` | The doc is locked. |
| `502` `{"error": "gaia_unavailable" \| "checkpoint_failed" \| "not_saved"}` | Gaia unreachable or erroring: before the write, at the checkpoint, or at the save. Nothing is written: a failed save is undone. |
| `405` | Another method than `PUT`. |

A write that answered anything but `200` left the doc as it was, so sending it again cannot add it twice. A
`200` can be lost on the way back; an `append` sent again after that is added twice.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `GAIA_URL` | (required) | Gaia origin, e.g. `http://localhost:8080` |
| `COLLAB_PORT` | `1234` | WebSocket and HTTP port (also serves the internal endpoint) |
| `COLLAB_SECRET` | `collab-dev-secret` in `development`/`test` | Shared secret of the internal endpoint. Required, and not the default, for any other `NODE_ENV` (missing `NODE_ENV` counts as `development`). Never logged. |
| `COLLAB_ALLOWED_ORIGINS` | (empty: every origin) | Comma-separated browser origins allowed to open a WebSocket, e.g. `http://localhost:4200` |
| `COLLAB_MAX_UPDATE_BYTES` | `524288` (512 KB) | Largest message a client may send |
| `COLLAB_MAX_WRITE_BYTES` | `1048576` (1 MB) | Largest body of an API content write (see Content writes) |
| `COLLAB_MAX_UPDATES_PER_SECOND` | `60` | Document and awareness updates per second per connection |
| `COLLAB_VERSION_IDLE_MS` | `300000` (5 min) | Time without changes before an auto version is taken (see Versions) |
| `COLLAB_AGENT_SESSIONS_PER_DOC` | `3` | Open agent sessions on one doc |
| `COLLAB_AGENT_MAX_FRAME_BYTES` | `262144` (256 KB) | Largest frame from an agent |
| `COLLAB_AGENT_MESSAGES_PER_SECOND` | `20` | Token bucket per agent session (burst of the same size); `stream.update` counts. Over it: `rate_limited` with `details.retryAfterMs`; refused for 10 s: close `4429` |
| `COLLAB_FEED_INTERVAL_MS`, `COLLAB_FEED_BUFFER_BYTES` | `250`, `1048576` | Least time between two `changes` to one session; queued feed that triggers a resync `snapshot` (contract §1.7) |
| `COLLAB_WATCH_SESSIONS`, `COLLAB_ACTIVITY_INTERVAL_MS` | `4`, `2000` | Open watches on the server; least time between two `activity` pings for one doc (contract §1.11) |
| `COLLAB_AGENT_MAX_CHANGES`, `COLLAB_AGENT_MAX_OPEN_SUGGESTIONS`, `COLLAB_AGENT_MAX_OPEN_NOTES`, `COLLAB_AGENT_MAX_STREAMS`, `COLLAB_AGENT_MAX_LEASES`, `COLLAB_STREAM_APPLY_MS`, `COLLAB_LEASE_EDITS` | `50`, `20`, `100`, `2`, `5`, `100`, `5` | Agent limits of contract §1.10, sent in `ready.limits`; enforced by the writes, streams and leases |

## Run

```bash
# with the hermes compose file (port 1234, Gaia on the host's :8080)
docker compose up collab

# or directly (Node 18+)
cd collab
npm install
GAIA_URL=http://localhost:8080 npm start
```

## Test

`npm test` here runs the collab tests against an in-process stub Gaia. The root `npm test` of the repo runs the
relay tests and then these.

## Out of scope

Per-doc sharing changes, comments and more than one instance.

Proposed, not built yet, so no longer listed as out of scope but not in scope either: agents act on a doc through
intents to this server, never as Yjs peers (ADR D-027; the session, `hello`, `ready`, `snapshot` and `stop` are
built, see Agent sessions); the server takes checkpoint versions (ADR D-028; auto, named, restore and checkpoint
versions and restores are built, see Versions);
the server and Prometheus share one editor schema (ADR D-029); and the server moves to its own repo once agent
intents land (ADR D-030). The proposed contract for the first three (intent messages, read-set hash, leases,
change feed, block ids, the proposed block, `schemaVersion`, versions and restore) is in
[`docs/agent-intents-contract.md`](docs/agent-intents-contract.md).

## Simulation harness for other processes

`npm run sim:serve -- --scenario <file>` serves the collab server and scripted people on a loopback port for an agent in another process: see `docs/sim-serve.md`.
