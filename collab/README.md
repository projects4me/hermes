# collab — Projects4Me Docs collab server

A [Hocuspocus](https://tiptap.dev/docs/hocuspocus) server that lets several browsers edit one Projects4Me doc
together. It holds each doc's Yjs document and awareness in memory, syncs them between the connected clients and
saves the document to Gaia. It is a separate process from the Hermes relay, with its own `package.json`,
Dockerfile and compose service, and shares no code with it (ADR D-022 in `../docs/architecture/decisions.md`).

## Contract

- **Document name:** `doc:<docId>`, where `docId` is a Gaia `Doc` id. Any other name is refused.
- **Token:** the client sends the user's Gaia OAuth access token as the Hocuspocus token.
- **Editor content:** the Y.XmlFragment `default` of the Y.Doc (Tiptap Collaboration's default field). Other
  shared types, such as a review `notes` map, are saved with the state but not rendered.

## Access

On connect the server calls Gaia with the client's token:

1. `GET /api/v1/user/me?include=aclPermissions`. A token Gaia refuses, or a user without an allowed `doc.get`
   permission, is refused.
2. `GET /api/v1/doc/<docId>`. A 401, 403 or 404 is refused.

The connection is **read-only** when the user has no allowed `doc.update` or the doc is `locked`. The server
drops updates from read-only connections.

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
| `{"type": "schema", "version": 1}` | Sent to every client when it connects: the editor schema version the server holds the doc in (see Schema). An editor whose Deltos version differs should open the doc read-only and ask the user to reload. |
| `{"type": "access", "readOnly": true, "reason": "locked"}` | This connection's access changed. `reason` is the one Gaia sent (`locked`, `unlocked`, `deleted` or `access`). From `readOnly: true` on, the server drops this client's updates. |
| `{"type": "deleted"}` | The doc was deleted; the connection is closed right after. |
| `{"type": "unsaved", "since": "2026-11-16T12:00:00.000Z"}` | Saving to Gaia has failed since `since`, for over 2 minutes. Also sent to clients that join while it lasts. |
| `{"type": "saved"}` | Gaia took the changes again after an `unsaved`. |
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

`version.name` takes a named version of the doc now, even if nothing changed, with the requester's token (so the
requester is the author). `name` is trimmed and must be 1 to 200 characters. Failure codes:

| Code | Meaning |
|---|---|
| `invalid` | `name` is missing, not a string, empty after trim or over 200 characters. |
| `forbidden` | The requester may not update the doc (no `doc.update`, or a read-only connection). |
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
| `forbidden` | The requester may not update the doc (no `doc.update`, or a read-only connection). |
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
- Checkpoint versions and thinning (Gaia's) are not built yet.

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
version 0. Deltos' `SCHEMA_VERSION` (today 1) is the server's. When a doc with stored content is loaded
(`src/schema-gate.js`, contract §2.4):

- **Lower:** Deltos' migrations run in order on the stored state, in one Yjs transaction, before any client syncs
  (0 → 1: every block gets a unique block id, a duplicate id gets a new one), and the version is set. The migrated
  doc is saved once (state only) with the opening user's token, or, when a reader opened it, as soon as a writer
  connects. Loading it again changes and saves nothing.
- **Higher:** none of the state reaches the doc. Every client of the doc is closed with `4409 schema too new`,
  and nothing is saved, then or when the doc is unloaded. The doc is checked again on its next load.
- **Equal:** loaded as is.
- A doc without stored content is not migrated; its first save carries no version, and its next load migrates
  it.

The log line says the doc name and the versions only. A schema change that changes what is stored raises the
version and ships its migration in Deltos; the collab server and Prometheus take the new tag together.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `GAIA_URL` | (required) | Gaia origin, e.g. `http://localhost:8080` |
| `COLLAB_PORT` | `1234` | WebSocket and HTTP port (also serves the internal endpoint) |
| `COLLAB_SECRET` | `collab-dev-secret` in `development`/`test` | Shared secret of the internal endpoint. Required, and not the default, for any other `NODE_ENV` (missing `NODE_ENV` counts as `development`). Never logged. |
| `COLLAB_ALLOWED_ORIGINS` | (empty: every origin) | Comma-separated browser origins allowed to open a WebSocket, e.g. `http://localhost:4200` |
| `COLLAB_MAX_UPDATE_BYTES` | `524288` (512 KB) | Largest message a client may send |
| `COLLAB_MAX_UPDATES_PER_SECOND` | `60` | Document and awareness updates per second per connection |
| `COLLAB_VERSION_IDLE_MS` | `300000` (5 min) | Time without changes before an auto version is taken (see Versions) |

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
intents to this server, never as Yjs peers (ADR D-027); the server takes checkpoint versions
(ADR D-028; auto, named and restore versions and restores are built, see Versions);
the server and Prometheus share one editor schema (ADR D-029); and the server moves to its own repo once agent
intents land (ADR D-030). The proposed contract for the first three (intent messages, read-set hash, leases,
change feed, block ids, the proposed block, `schemaVersion`, versions and restore) is in
[`docs/agent-intents-contract.md`](docs/agent-intents-contract.md).
