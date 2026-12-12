# Collab server contract: agent intents, editor schema, versions

Status: **proposed**, not built. This is the contract for ADRs D-027 (intent API), D-028 (versions and restore)
and D-029 (shared editor schema) in `../../docs/architecture/decisions.md`, and Gaia Docs D-006 to D-008. It
extends what is built today (`../README.md`: document names, Gaia token access, the access endpoint, client
messages and limits; the editor schema: the Deltos package) and follows the Clio PoC (`Pr4M/clio`: a gate that
decides, a writer that streams into its own block, accept and reject by a person).

Parties: the **collab server** (this folder), **Prometheus** (the Docs editor), the **agent** (Clio in Ares, or any
agent Ares runs) and **Gaia** (authority on access, storage of `Doccontent`, `Docversion` and `Docassist`).

Words used below:

- **Block**: a top-level node of the editor fragment `default`, or a direct child of a proposed block (§2.3).
- **Accepted view** of a block: its content as if every pending suggestion in it were rejected: text marked
  `suggestionInsert` left out, text marked `suggestionDelete` kept, proposed blocks of op `insert` left out and of
  op `delete` unwrapped.
- **Person**: a browser connection of a user (today's Hocuspocus clients). **Agent session**: one intent
  connection (§1).

---

## Part 1 — Intent API (D-027)

### 1.1 Connection

An agent opens a WebSocket to the collab server's port at path **`/intents`** (the Hocuspocus document path is
unchanged). Frames are JSON text, one message per frame. Binary frames are refused (close `4400`). `/intents`
refuses any request that carries an `Origin` header (403): agents send none, so a browser can never open an agent
session.

The first frame must be `hello`, within 5 s of the upgrade, else close `4401 hello timeout`:

```json
{"type": "hello", "protocolVersion": 1, "schemaVersion": 2,
 "docId": "<Gaia Doc id>", "requestId": "<Gaia Docassist id>", "token": "<bearer token>"}
```

The token travels in the first frame, not in the URL, so it never reaches access logs. It is never logged.

Instead of `hello`, the first frame may be `watch` (§1.11): a connection that only hears of activity on docs. A
`hello` with `"observe": true` and no `requestId` opens a read-only observe session (§1.12).

### 1.2 Authentication: who the agent is and who it acts for

- **Service identity.** The token is the agent's own Gaia token: the token of the agent user, obtained by Ares
  through the agent-delegation grant (Gaia RBAC D-067, a runtime acting as the agent) or by the agent's own client
  credentials. The collab server never holds a service account of its own for content (Gaia Docs D-003).
- **Acting for a user.** The user comes from Gaia, never from the agent: `requestId` names the `Docassist` row
  Gaia created when the person asked for help (Gaia Docs D-008). That row's `requestedBy` is the user the agent acts
  for (`actedFor`).

On `hello` the server calls Gaia with the agent's token, as for a person (README "Access"):

1. `GET /api/v1/user/me?include=aclPermissions`: the token must be valid and the agent user's `doc.get` must not
   be denied (no row allows, as for a person: README "Access").
2. `GET /api/v1/doc/<docId>`: 401, 403 or 404 refuse. A `locked` doc refuses (`doc_locked`).
3. `GET /api/v1/docassist/<requestId>`: it must exist, have `docId` equal to `docId`, name this agent user as its
   agent, and be in an open state (not finished, failed or cancelled). Otherwise `request_mismatch`. Its `kind`
   decides whether the session's suggestions are owner-only: `proactive` makes them so (§2.2, D-039); any other
   kind (asked runs) leaves them decidable by any writer.

It then checks, in the server:

4. `protocolVersion` is `1` and `schemaVersion` equals the server's (§2.4), else `protocol_version` /
   `schema_version`.
5. At least one person with write access is connected to `doc:<docId>`. Suggestions are saved like any edit, with
   a connected person's token (Gaia Docs D-003, D-007); without one there is nobody to save them, so the session is
   refused with `no_writer`. (Unattended agents on closed docs are out of scope.)
6. Fewer than `COLLAB_AGENT_SESSIONS_PER_DOC` agent sessions are open on the doc, and none for the same
   `requestId` (`too_many_sessions`).

A refusal is an `error` frame (§1.9) followed by a close (`4401` for authentication, `4403` for access and
`request_mismatch`, `4409` for versions, `4429` for session limits). On success:

```json
{"type": "ready", "sessionId": "<server id>", "actedFor": "<user id>", "checkpointVersionId": "<Docversion id>",
 "limits": {"maxFrameBytes": 262144, "maxChangesPerPropose": 50, "maxStreamUpdatesPerSecond": 10,
            "leaseEdits": 5, "maxOpenSuggestions": 20, "maxOpenNotes": 100, "maxOpenStreams": 2,
            "maxLeases": 5}}
```

followed by a `snapshot` (§1.7). `checkpointVersionId` is the version the server took (or reused) before sending
`ready` (§3.1). A checkpoint that cannot be saved refuses the `hello` with `checkpoint_failed` and close `4503`.

**While connected.** Agent sessions take part in the access re-check of ADR D-023: when Gaia calls
`POST /internal/docs/<docId>/access`, each agent session is re-checked with its own token (steps 1 to 3). A refusal,
a `locked` doc, a `deleted` doc or a closed request ends the session: `stopped` with `access_lost`, `locked`,
`deleted` or `request_closed`, then close (`4403`, and `1000` for `deleted`). A re-check Gaia cannot answer ends the
session only for the reasons `locked` and `access`. When the last person with write access leaves, open streams end
(`lease.ended` with reason `no_writer`) and the session stays open, read-only, until a writer returns (while a reader
keeps the doc loaded); `propose`, `stream.start` and `note` are refused with `no_writer` meanwhile. When the doc
unloads (for example its last connection closed after a missed ping or a reconnect), every session on it ends with
`stopped` `unloaded` and close `1000`, its streams removed and its leases ended (`lease.ended` `stopped`): a session
reads and writes the document it opened on, and a reconnect loads a new one. The agent opens a new session once a
person is back. A `hello` whose doc unloads, or whose last writer leaves, while it takes its checkpoint is refused
with `no_writer`.

### 1.3 Requests and replies

Every message the agent sends after `hello` carries a `ref` (a string the agent chooses, unique within the
session). The server answers each with exactly one `ok` or `error` carrying the same `ref`:

```json
{"type": "ok", "ref": "p1", "suggestionIds": ["s_…"], "blockIds": ["k3m…"]}
```

Server-initiated messages (`snapshot`, `changes`, `suggestion`, `lease.ended`, `stopped`) carry no `ref`.

### 1.4 Read-set hash

Every write (`propose`, `stream.start`, `note`, `lease`) carries a **read set**: the blocks the agent based it
on, each with the hash it read.

```json
"readSet": [{"blockId": "k3m9x0a1b2c4", "hash": "9f2c…"}, {"blockId": "p0q8…", "hash": "41aa…"}]
```

- **What is hashed.** The block's **accepted view**, as ProseMirror JSON without the `blockId` attributes of the
  block and its children, serialized with keys sorted and no whitespace, hashed with SHA-256, hex lower case.
  Pending suggestions do not count, so an agent's own suggestions (and other agents') never make its read set
  stale; this is the Clio rule that the agent never reacts to its own text.
- **Who computes it.** The server, in the `snapshot` and `changes` it sends (§1.7). The agent copies the hash; it
  never computes one.
- **When it is checked.** When the server receives `propose`, `stream.start`, `note` and `lease`, before
  anything is applied. Not on `stream.update`: a stream is protected by its lease (§1.6), so a person who keeps
  typing in the paragraph that triggered the stream does not cut it off. The agent sees those edits in `changes`
  and may `stream.cancel` and start again (Clio's revise).
- **Mismatch.** Any listed block that no longer exists or whose hash differs refuses the whole message with
  `stale`, `details.changed: [blockId…]`; nothing is applied. Every block a write targets (anchor, replaced range,
  noted block) must be in its read set, else `bad_message`.
- **Order of checks.** The server checks a write in this order and replies with the first failure only:
  1. message shape and limits (`bad_message`, `too_large`, `rate_limited`);
  2. every target is in the read set (`bad_message`);
  3. every read-set block exists and its hash matches (`stale`; a missing block is `stale`, not `unknown_block`);
  4. every target exists (`unknown_block`, for a `leaseId`/`streamId` `not_found`);
  5. content is valid (`invalid_content`);
  6. no target is inside a pending suggestion (`conflict`), or leased by another session (`lease_conflict`);
  7. pending limits (`too_many_pending`).

  Because step 2 runs before step 4, `unknown_block` only occurs for targets of `stream.update` and other messages
  that carry no read set.

### 1.5 Messages

#### `propose` — a suggested change, applied at once

```json
{"type": "propose", "ref": "p1", "readSet": [...], "reason": "Adds the fields the overview names",
 "changes": [
   {"op": "insertBlocks", "after": "k3m9x0a1b2c4", "content": [<ProseMirror block nodes>]},
   {"op": "replaceText", "blockId": "p0q8…", "from": 12, "to": 19, "text": "deletedAt"},
   {"op": "deleteBlocks", "blockIds": ["z1…", "z2…"]},
   {"op": "replaceBlocks", "blockIds": ["z3…"], "content": [<ProseMirror block nodes>]}
 ]}
```

| `op` | Fields | Applied as |
|---|---|---|
| `insertBlocks` | `after` (block id, or `null` for the start of the doc), `content` | One proposed block, op `insert`, holding `content` |
| `replaceText` | `blockId`, `from`, `to`, `text` | `suggestionDelete` on the range, `suggestionInsert` of `text` right after it. `from`/`to` are offsets into the block's accepted-view plain text (the `text` of §1.7), `0 ≤ from ≤ to`; `from = to` is a pure insert, empty `text` a pure delete. The block must be a textblock (paragraph, heading, code block) and hold no pending suggestion mark, else `conflict`, so accepted-view offsets equal document offsets |
| `deleteBlocks` | `blockIds` (consecutive, same parent) | One proposed block, op `delete`, wrapping those blocks unchanged |
| `replaceBlocks` | `blockIds` (consecutive, same parent), `content` | A `delete` proposed block wrapping them followed by an `insert` proposed block with `content`, both with the same suggestion id |

- Each change gets its own suggestion id (server-made, returned in `ok.suggestionIds` in order), so a person can
  accept them one by one. The whole `propose` is applied in one Yjs transaction: all changes or none.
- `content` is a list of ProseMirror JSON block nodes valid in the schema of §2. It must not contain
  `blockId` attributes, suggestion marks or proposed blocks: the server assigns ids and marks. Invalid content is
  `invalid_content` with the schema error in `details`.
- A change may not touch a block inside another pending suggestion (a proposed block, or text already marked):
  `conflict`, `details.suggestionId`. An agent never changes accepted content directly (D-027).
- `reason` (optional, ≤ 500 characters) is stored on every suggestion of the message.
- `ok` carries `suggestionIds` (one per change, in order) and `blockIds`: the ids of the proposed blocks made, in
  order (none for `replaceText`, two for `replaceBlocks`). A block may be the target of one change per message,
  else `bad_message`. A code block takes no marks, so `replaceText` on one is `conflict`; use `replaceBlocks`.

#### `stream` — a proposal written out as it is generated

```json
{"type": "stream.start",  "ref": "s1", "streamId": "w1", "readSet": [...], "after": "k3m9x0a1b2c4", "reason": "Fields table"}
{"type": "stream.update", "ref": "s2", "streamId": "w1", "content": [<ProseMirror block nodes so far>]}
{"type": "stream.end",    "ref": "s3", "streamId": "w1", "content": [<final nodes>]}
{"type": "stream.cancel", "ref": "s4", "streamId": "w1"}
```

- `stream.start` checks the read set, inserts an empty proposed block (op `insert`, `streaming: true`) after
  `after`, takes a lease on it (§1.6) and answers `ok` with its `suggestionIds: [id]`, `blockIds: [id]` and the
  `leaseId`, so the agent can match a later `lease.ended` to the stream. A `streamId` is used once per session
  (`bad_message`).
- `stream.update` **replaces** the proposed block's whole content with `content` (the agent renders what it has
  so far, Clio's model). Replacing, not appending, keeps a lost or coalesced update harmless. The server applies
  at most one update per `COLLAB_STREAM_APPLY_MS` (100 ms) per stream: when updates arrive faster, it applies the
  latest and answers the skipped ones `ok` with `coalesced: true`. An update over
  `maxStreamUpdatesPerSecond` is `rate_limited`.
- `stream.end` applies the final content (optional; without it the last update stands) and sets
  `streaming: false`. A stream ended with empty content, or that never got any, is removed. `ok` carries
  `removed` (boolean). `stream.end` and `stream.cancel` end the stream's lease without a `lease.ended`.
- `stream.cancel` removes the proposed block. So does the end of the session, the lease ending (§1.6) or the
  person rejecting it: the agent then gets `suggestion` with `state: "rejected"` when a person rejected it, or
  `state: "expired"` when the server removed it (with `lease.ended` when its lease ended), and must stop writing;
  further updates are `not_found`.
- At most 2 streams are open per session (`too_many_pending`).

#### `note` — a review note on a block

```json
{"type": "note", "ref": "n1", "readSet": [...], "blockId": "p0q8…", "text": "This contradicts the Access section.",
 "quote": {"from": 4, "to": 31}, "severity": "warning"}
```

- Stored in the Y.Map `notes` of the Y.Doc (saved with the state, not rendered into `html`), keyed by a
  server-made note id:
  `{id, blockId, text, quote, severity, state: "open", source: "agent", authorId, actedFor, requestId, createdAt}`.
- `text` ≤ 2,000 characters; `quote` (optional) is a plain-text range of the block as in `replaceText`;
  `severity` is `info` (default) or `warning`.
- The note id is `n_` + 12 characters `[0-9a-z]`; `ok` carries it as `noteId`.
- A person resolves (`state: "resolved"`) or dismisses (`state: "dismissed"`) a note in the editor; the agent sees
  that in `changes`. A note whose block is deleted is kept with `state: "orphaned"` until a person clears it.

#### `stop` — end the agent's work on the doc

```json
{"type": "stop", "ref": "x1", "reason": "done"}
```

`reason` is `done`, `cancelled` or `failed`. The server removes open streams, releases the session's leases,
answers `ok`, sends `stopped` and closes with `1000`. Suggestions and notes already applied stay for a person to
decide. Closing the socket without `stop` does the same (reason `disconnected`).

### 1.6 Leases

A lease reserves a **region** for one agent session: a list of block ids (and, for a stream, its proposed block).

```json
{"type": "lease",         "ref": "l1", "readSet": [...], "blockIds": ["p0q8…", "p0q9…"]}
{"type": "lease.release", "ref": "l2", "leaseId": "<id from ok>"}
```

- **Granted** when the read set matches, every block in `blockIds` is in it, and no other agent session holds a
  lease on any of them (`lease_conflict`, `details.heldBy: sessionId`). `ok` returns `leaseId` and `editsLeft`.
  `stream.start` takes one on its proposed block without asking.
- **Effect.** While it lasts, other agent sessions' writes that target a leased block are refused with
  `lease_conflict`. People are never blocked by a lease.
- **Counted in observed edits, not time.** Each Yjs update from a person's connection that changes the accepted
  view of a leased block counts one edit (one update touching several leased blocks counts once). After
  `COLLAB_LEASE_EDITS` edits (default 5) the lease ends. A slow agent or a slow network therefore keeps its lease
  as long as people leave the region alone. Edits outside the region, agent edits and suggestion decisions do not
  count.
- **Ends** on `lease.release`, after the edit count, when every leased block is deleted, on `stop`, when the
  session closes, and when a restore (§3.2) removes a leased block. The server sends
  `{"type": "lease.ended", "leaseId": "…", "reason": "released|edits|deleted|stopped|restored|no_writer"}`; a stream holding
  the lease is removed (reason other than `released`).
- At most 5 leases per session.

### 1.7 Change feed

The agent reads the doc only through the feed.

**`snapshot`**, after `ready` and whenever the server resyncs the session:

```json
{"type": "snapshot", "seq": 0, "schemaVersion": 2,
 "blocks": [{"blockId": "k3m…", "hash": "9f2c…", "type": "paragraph", "text": "Contacts are…",
             "node": {<ProseMirror JSON, accepted view>}, "parentId": null, "authors": ["<user id>", …]}],
 "suggestions": [{"id": "s_…", "kind": "proposedBlock|insert|delete", "blockIds": ["…"], "source": "agent",
                  "authorId": "…", "requestId": "…", "streaming": false}],
 "notes": [{<note>}]}
```

`blocks` are in document order; `text` is the plain text of the accepted view (block nodes separated by `\n`), the
base of `replaceText` and `quote` offsets; `parentId` is set for the children of a proposed block. Pending
suggestions are listed separately, so the agent can see what is already proposed (Clio's "no duplicate, at most N
pending" check).

`authors` (D-037) are the people who wrote the block, as user ids in first-write order: everyone whose connection's
update touched it (changed its content or attributes, or added it) since authors are recorded. Updates of agent
sessions, restores and the server's own transactions add no one; accepting a suggestion is a person's update, so an
accepted suggestion is credited to the person who accepted it. Blocks nobody has written since then (content from
before this field, or written only by agents) have `[]`: an agent treats that as unknown, not as nobody. The server
keeps authors in the Y.Map `blockAuthors` of the doc (block id → user ids), so they are saved and loaded with it;
the editor never writes that map. A block keeps at most 100 authors. `authors` and `by` are advisory: the map is part
of the shared doc, so a modified client could change it; they are not a permission check.

**`changes`**, coalesced, at most one per `COLLAB_FEED_INTERVAL_MS` (250 ms) per session:

```json
{"type": "changes", "seq": 7, "origin": ["person", "self"],
 "blocks": [{"op": "upsert", "blockId": "…", "after": "<previous block id or null>", "hash": "…", "type": "…",
             "text": "…", "node": {…}, "parentId": null, "authors": ["…"], "by": ["<user id>"]},
            {"op": "delete", "blockId": "…"}],
 "suggestions": [{"op": "upsert", …}, {"op": "delete", "id": "s_…"}],
 "notes": [{"op": "upsert", …}]}
```

- `seq` grows by one per message. `origin` lists who caused the changes in the batch: `person`, `self` (this
  session), `agent` (another session), `restore`.
- Every block `upsert` carries `authors` (as in `snapshot`) and `by`: the people whose updates in this batch touched
  the block, in first-touch order; `[]` when only agents, restores or the server changed it.
- A block appears when its accepted view or its position changed. Changes inside a pending suggestion only change
  the `suggestions` list.
- **Backpressure.** When more than `COLLAB_FEED_BUFFER_BYTES` (1 MB) of feed is waiting to be sent to a session
  (a slow agent), the server drops the queued `changes` and sends a fresh `snapshot` with the next `seq`.

**`suggestion`**, when one of this session's suggestions leaves the doc (§2.3):

```json
{"type": "suggestion", "id": "s_…", "state": "accepted|edited|rejected", "by": "<user id>"}
{"type": "suggestion", "id": "s_…", "state": "expired", "by": null}
{"type": "suggestion", "id": "s_…", "state": "rejected", "by": "<user id>", "reason": "Too long, keep it to one line"}
```

The outcome is detected from the doc (§2.3): `accepted`, `edited` (accepted by editing it) or `rejected` by a
person, `expired` when the server removed it itself. An `accepted` or `edited` arrives up to a second after the
accept, once the server has seen whether an edit followed. The second form follows the first when the person gives a rejection
reason (`decision.reason`, §2.3) within a minute: the same id and state, with `reason` added. An agent treats it as
adding the reason to a decision it already has, not as a second decision.

### 1.8 Attribution

Every suggestion mark and proposed block the server writes carries, in the attributes of §2.2 (all set by the
server; the agent sets only `reason`):

| Attribute | Value |
|---|---|
| `id` | Suggestion id, `s_` + 12 characters `[0-9a-z]`, unique in the doc; shared by every mark and node of one change |
| `source` | `agent` (`human` is reserved for a person's suggestion mode) |
| `authorId` | The agent user's id (from `user/me` of the agent's token) |
| `actedFor` | `Docassist.requestedBy` |
| `requestId` | The `Docassist` id |
| `reason` | From the message, ≤ 500 characters, or null |
| `createdAt` | Server time, ISO 8601 UTC |

Notes carry the same fields (§1.5). The Yjs transactions the server makes carry origin `agent:<sessionId>`, so
saves and the feed can tell them apart. An accepted suggestion becomes ordinary content saved with the accepting
person's token (Gaia Docs D-007); the attributes go with the marks, so `html` keeps who proposed what only until
it is accepted. The long-term record is `Docassist`.

What people write carries no attributes; who wrote each block is the feed's `authors` (§1.7, D-037). The Yjs
transactions that record it carry origin `authors`.

### 1.9 Errors

```json
{"type": "error", "ref": "p1", "code": "stale", "message": "Blocks changed since read", "details": {"changed": ["p0q8…"]}}
```

| `code` | When | Closes |
|---|---|---|
| `bad_message` | Not JSON, unknown `type`, missing or wrong field, target not in read set | no (`4400` before `ready`) |
| `protocol_version` / `schema_version` | `hello` versions differ from the server's | `4409` |
| `unauthenticated` | Token refused by Gaia, or no `hello` in 5 s | `4401` |
| `forbidden` | `doc.get` denied, doc not visible, or access lost on re-check | `4403` |
| `request_mismatch` | `Docassist` missing, for another doc or agent, or closed | `4403` |
| `ai_mode` | Observe `hello` (§1.12) on a doc whose `aiMode` is not `mine` or `everywhere`; `details.aiMode` | `4403` |
| `doc_locked` | Doc locked (at `hello`, or on re-check) | `4403` |
| `no_writer` | No person with write access connected | at `hello`: `4403`; later: no |
| `too_many_sessions` | Session limit per doc, or a session for this `requestId` exists | `4429` |
| `stale` | Read-set mismatch; `details.changed` | no |
| `unknown_block` | A target block id does not exist | no |
| `conflict` | Target inside a pending suggestion; `details.suggestionId` | no |
| `lease_conflict` | Target leased by another session; `details.heldBy` | no |
| `invalid_content` | `content` not valid in the schema, or contains ids, marks or proposed blocks | no |
| `too_large` | Frame over `maxFrameBytes`, or over `maxChangesPerPropose` changes | frame: `1009` |
| `too_many_pending` | Open suggestions, streams, notes or leases over their limit | no |
| `rate_limited` | Over the message rate; `details.retryAfterMs`; the `ref` stays unused | no; refused for 10 s in a row: `4429` |
| `not_found` | Unknown `streamId` or `leaseId` (also after it was removed) | no |
| `read_only` | A write (any message but `stop`) from an observe session (§1.12) | no |
| `checkpoint_failed` | The checkpoint version (§3.1) could not be saved at `hello` | `4503` |
| `internal` | Unexpected server failure; nothing was applied | no |

`stopped` is sent before every server-side close after `ready`:
`{"type": "stopped", "reason": "done|cancelled|failed|disconnected|locked|deleted|access_lost|request_closed|schema_version|unloaded|ai_mode"}`
(`ai_mode` only for observe sessions, §1.12).

### 1.10 Limits and batching of agent writes

| Variable | Default | Meaning |
|---|---|---|
| `COLLAB_AGENT_SESSIONS_PER_DOC` | `3` | Open agent sessions on one doc |
| `COLLAB_AGENT_MAX_FRAME_BYTES` | `262144` (256 KB) | Largest frame from an agent |
| `COLLAB_AGENT_MESSAGES_PER_SECOND` | `20` | Token bucket per session, burst of the same size; `stream.update` counts |
| `COLLAB_AGENT_MAX_CHANGES` | `50` | Changes in one `propose` |
| `COLLAB_AGENT_MAX_OPEN_SUGGESTIONS` | `20` | Undecided suggestions of one session |
| `COLLAB_AGENT_MAX_OPEN_NOTES` | `100` | Open notes of one session |
| `COLLAB_AGENT_MAX_STREAMS` | `2` | Open streams of one session |
| `COLLAB_AGENT_MAX_LEASES` | `5` | Leases held by one session |
| `COLLAB_STREAM_APPLY_MS` | `100` | Least time between two applied updates of one stream |
| `COLLAB_LEASE_EDITS` | `5` | Person edits that end a lease |
| `COLLAB_FEED_INTERVAL_MS` | `250` | Least time between two `changes` to one session |
| `COLLAB_FEED_BUFFER_BYTES` | `1048576` | Queued feed that triggers a resync `snapshot` |
| `COLLAB_WATCH_SESSIONS` | `4` | Open watches on the server (§1.11) |
| `COLLAB_ACTIVITY_INTERVAL_MS` | `2000` | Least time between two `activity` pings for one doc (§1.11) |

Batching: one `propose` is one Yjs transaction; stream updates are applied at most every `COLLAB_STREAM_APPLY_MS`
as one transaction each. People receive them as ordinary Yjs updates. They schedule saves like any edit (README
"Persistence"); they do not count against a person's `COLLAB_MAX_UPDATES_PER_SECOND`.

### 1.11 Watch: activity on docs in a proactive AI mode (D-035)

A service (Clio in Ares, for its proactive mode) learns that a doc has activity without opening a session. Its
first frame on `/intents`, within 5 s, is:

```json
{"type": "watch", "protocolVersion": 1, "token": "<service token>"}
```

- **Token.** The service's own Gaia token (the `ares` service client, Gaia rbac D-066). The server checks it with
  `GET /api/v1/doc?limit=1`: a refusal is `unauthenticated`, close `4401`. A missing token is `unauthenticated`,
  another `protocolVersion` is `protocol_version` (`4409`), more than `COLLAB_WATCH_SESSIONS` watches on the server
  `too_many_sessions` (`4429`; the token is checked first, so only accepted watches count). On success:

  ```json
  {"type": "watching", "watchId": "w_…", "activityIntervalMs": 2000}
  ```

- **Docs.** A watch hears only of loaded docs (a person is connected). The server reads each one with the watch's
  token, `GET /api/v1/doc/<docId>`, when the doc loads, when the watch opens, on every access re-check (§1.2
  "While connected") and every 5 minutes while the watch is open. A refused read means nothing is sent for that doc; a read Gaia cannot answer keeps what the
  watch knew. `aiMode` comes from that read (`asked` when the doc has none).
- **Activity.** For a doc whose `aiMode` is `mine` or `everywhere`, when a person's update changed the accepted view
  (a block's accepted view or its position), at most one per `COLLAB_ACTIVITY_INTERVAL_MS` per doc:

  ```json
  {"type": "activity", "docId": "<Doc id>", "projectId": "<Project id>", "aiMode": "mine", "by": ["<user id>"],
   "at": "2026-12-08T10:00:02.000Z"}
  ```

  `by` lists the people whose updates were in the batch. Agents' writes (origin `agent:`), restores and suggestions
  that leave the accepted view are not activity. The ping carries no content: the agent opens a session (or an
  observe session, §1.12) to read the doc.
- **No writes.** Every frame a watch sends is answered `error` `forbidden` (with its `ref`), within
  `COLLAB_AGENT_MESSAGES_PER_SECOND`; a binary frame closes `4400`, a frame over `maxFrameBytes` `1009`, refusals for
  10 s `4429`. The server ends a watch only when it stops (`stopped` `disconnected`, close `1001`); the service
  reconnects after any close.

### 1.12 Observe: the feed without a request, on docs in a proactive AI mode (D-036)

After an `activity` ping (§1.11) an agent (Clio, for its proactive mode) reads the doc to decide whether a run is
worth it, without logging a `Docassist` run just to look. Its first frame on `/intents`, within 5 s, is a `hello`
with `observe` and no `requestId`, with the agent's own (delegated) token as in §1.2:

```json
{"type": "hello", "observe": true, "protocolVersion": 1, "schemaVersion": 2, "docId": "<Gaia Doc id>",
 "token": "<bearer token>"}
```

- **Checks.** §1.2 steps 1 and 2 (token, `doc.get`, the doc readable and not locked), then the doc's `aiMode`, from
  the same read (`asked` when it has none), must be `mine` or `everywhere`, else `ai_mode` with `details.aiMode`
  (close `4403`). Then the versions (step 4). The doc must be loaded (a person, writer or reader, has it open),
  else `no_writer` (`4403`). A `requestId` in an observe `hello` (even `null`: leave the field out), or an
  `observe` that is not a boolean, is `bad_message` (`4400`).
- **Limit.** One observe session per agent user per doc (`too_many_sessions`, `4429`). Observe sessions do not
  count toward `COLLAB_AGENT_SESSIONS_PER_DOC`, and the agent may hold a regular session on the same doc beside one.
- **No checkpoint.** The server takes no version (§3.1). `ready` says so:

  ```json
  {"type": "ready", "sessionId": "<server id>", "observe": true, "actedFor": null, "checkpointVersionId": null,
   "limits": {…}}
  ```

- **Feed only.** The session receives `snapshot` and `changes` (§1.7) and nothing else: no `suggestion`, no
  `lease.ended`. Every message but `stop` is answered `error` `read_only` (with its `ref`; an unknown type stays
  `bad_message`), within `COLLAB_AGENT_MESSAGES_PER_SECOND`. `stop` ends it as in §1.5.
- **Ends** as a regular session does (§1.2 "While connected"): `access_lost`, `locked`, `deleted` on the access
  re-check, `unloaded` when the doc unloads, `disconnected`. It also ends with `stopped` `ai_mode` (close `4403`)
  when a re-check reads an `aiMode` other than `mine` or `everywhere`. Observe sessions are re-checked with their own
  token on every access re-check and every 5 minutes, because Gaia does not report a mode change yet (D-035). To act,
  the agent asks Gaia for a `Docassist` and opens a regular session.

---

## Part 2 — Editor schema (D-029)

One schema package used by the Prometheus editor and the collab server. It is the Deltos package
(`projects4me/deltos`), which both consume as a git dependency pinned to a commit
(`"deltos": "git+https://github.com/projects4me/deltos.git#c61526d993cd0b5ada910425e41afa398e9edcf3"`; the collab server since issue 5285, schema version 2 since issue 5549), and
holds today's schema plus the parts below. The collab server implements §2.4 since issue 5286.

### 2.1 Block ids

- **Attribute** `blockId` on every block node type: `paragraph`, `heading`, `bulletList`, `orderedList`,
  `taskList`, `blockquote`, `codeBlock`, `diagram`, `horizontalRule`, `table`, `proposedBlock`. List items, task items, table
  rows and cells have none: intents work on whole blocks. Rendered as `data-block-id`, parsed back from it.
- **Format** 12 characters `[0-9a-z]`, random (`crypto.getRandomValues`, no new dependency), unique within the
  doc.
- **Assigned by** whoever creates the block: the editor for typing and pasting, the server for agent content and
  migration. One normalize step in the package, run by the editor as a ProseMirror `appendTransaction` plugin and
  by the server before it applies an intent and when it loads a doc:
  1. a block without an id gets a new one;
  2. a block whose id already appeared earlier in document order gets a new one (pastes, duplicates, two
     concurrent splits).
- **Kept stable**: the id stays on text edits, mark changes, attribute changes and a type change between block
  types (paragraph ↔ heading, through `setNode`, which keeps the shared attribute). On a **split** the first part
  keeps the id and the second gets a new one; on a **join** the first block keeps its id and the second's id
  goes. A move (drag) keeps the id when ProseMirror moves the node; a cut and paste keeps it unless the id is
  already in the doc. Accepting a proposed block (§2.3) keeps its children's ids.
- Two editors normalizing the same duplicate at once each write a new id; Yjs keeps one of them, and both are
  unique, so the result is still valid.

### 2.1a The diagram block (schema version 2)

**Node** `diagram`: a diagram kept as its source text (Mermaid for now). Group `block`, content `text*` (no marks),
`code` and `defining`, like a code block. Attribute `language` (default and only value today: `mermaid`; anything
else reads as `mermaid`), rendered as `data-language`. Its HTML is `<pre data-type="diagram" data-language="mermaid"
data-block-id="…">source</pre>` and its plain text is the source, so `html` and `plainText` in `Doccontent` carry it
like any other block. It has a `blockId` (§2.1) and is a block for intents and versions like any other. The editor
draws it; the server stores the source and never renders the diagram.

**Migration 1 → 2**: every `codeBlock` whose `language` names a diagram language (any case) and that holds only text
becomes a `diagram` block, keeping its block id and source text. Other code blocks stay.

### 2.2 Suggestion attributes

Unchanged from today: `id`, `source`, `authorId`, `actedFor`, `requestId`, `reason`, `createdAt`, rendered as
`data-suggestion-id` and `data-suggestion-<name in lower case>`. The proposed block carries the same set.

`ownerOnly` (boolean, default `false`, Deltos ≥ `dfb0641`): rendered as `data-owner-only="true"` and left out when
`false`. A session of a `proactive` Docassist request (§1.2 step 3) sets `ownerOnly: true` on every suggestion mark,
proposed block and note it writes; sessions of other requests leave it out. An owner-only suggestion can be decided
only by its `actedFor` (§2.3 "Who"). On a note it is informational: the server enforces nothing for notes.

### 2.3 Proposed block and how it coexists with the marks

**Node** `proposedBlock`:

| | |
|---|---|
| Group / content | `block` / `block+` (no `proposedBlock` inside, no suggestion marks inside) |
| Attributes | `blockId`, `op` (`insert` or `delete`), `streaming` (boolean, default `false`) and the attributes of §2.2 |
| HTML | `<section data-proposed-block data-op="insert" data-block-id="…" data-suggestion-id="…" …>…</section>`, parsed back from `section[data-proposed-block]` |
| Editing | Op `insert`, not streaming: editing its content accepts it first (implicit accept, below). Op `delete`, and any streaming block: its content cannot be edited. The editor offers accept and reject on it |

**Which to use.** Inline marks for a change inside one textblock (`replaceText`). A proposed block for whole
blocks: new blocks (`insert`, which marks cannot express for a table or a list), removed blocks (`delete`, wrapping
them unchanged) and replaced blocks (`delete` then `insert` with the same suggestion `id`). Marks and nodes never
nest: a block inside a proposed block carries no marks, and a block with pending marks cannot be wrapped (§1.5
`conflict`).

**One decision per suggestion id.** Accept or reject applies to every mark and node with that `id`, in one
transaction:

| Suggestion | Accept | Reject |
|---|---|---|
| `suggestionInsert` mark | Remove the mark; the text stays | Delete the marked text |
| `suggestionDelete` mark | Delete the marked text | Remove the mark; the text stays |
| `proposedBlock` op `insert` | Unwrap: its children take its place, keeping their ids | Delete the node and its content |
| `proposedBlock` op `delete` | Delete the node and its content | Unwrap |

- **Who.** A person whose connection is not read-only, in the editor. An agent has no accept or reject message.
  The resulting edit is saved with that person's token (Gaia Docs D-007) and is refused while the doc is locked.
  An **owner-only** suggestion (§2.2) can be decided only by its `actedFor`. When a person's update removes the id
  of an owner-only suggestion made for someone else (an accept, a reject, an implicit accept, deleting the text or
  blocks around it), the server undoes that whole update right away and sends that connection
  `{"type": "suggestion.refused", "id": "s_…"}` for each such id. The undo reaches every client like any edit, so
  the person's editor shows the suggestion again. The removal decides nothing: no outcome, no `suggestion` frame,
  no Gaia record. The editor should not offer accept and reject on such a suggestion to anyone but `actedFor`; the
  server check is the backstop. Restores (§3.2) and the server's own removals (`expired`) are not refused.
- **A streaming proposed block** can be rejected (the agent is told and stops writing, Clio's Stop) but not
  accepted until `streaming` is `false`.
- **Implicit accept.** When a person edits the content of a finished (`streaming: false`) insert suggestion (text
  marked `suggestionInsert`, or a proposed block of op `insert`), the editor first accepts the whole suggestion id
  (every mark and node with that `id`, so the delete half of a replace goes too) in a transaction of its own, then
  applies the edit in the next one. The outcome is `edited`, not `accepted`: the content kept differs from what
  the agent wrote. The server holds each accept by a person until that connection's next update, or 1 second:
  when that update changes a top-level block the accepted content is in (the block of its text, or a child of its
  unwrapped proposed block), the outcome is `edited`, otherwise `accepted`; other connections' updates in between
  do not count. An explicit accept that the same person follows within the second by typing in that block reads
  as `edited` too. Text marked `suggestionDelete`, proposed blocks of op `delete` and streaming blocks
  cannot be edited.
- **How the server learns the decision.** The editor sends no decision message: the server detects it from the
  Y.Doc. After applying each Yjs update from a person's connection, it looks at every suggestion id that was in
  the doc before the update and is gone after it, and judges each part of the id:
  - its **insert** part (text marked `suggestionInsert`, proposed blocks of op `insert`) is **kept** when any of
    its content is still in the doc as ordinary content (the text, without the mark; the proposed block's children,
    by block id, outside any proposed block), and **removed** otherwise;
  - its **delete** part (text marked `suggestionDelete`, proposed blocks of op `delete`) is **removed** when none of
    its content is still in the doc, and **kept** otherwise.

  The id is `accepted` when its insert part (if it has one) is kept and its delete part (if it has one) is
  removed, as in the Accept column above; otherwise it is `rejected`. That covers a person deleting the text around
  a suggestion, too. The editor commits each accept or reject (and the implicit accept) as its own transaction, so
  the server judges it in an update of its own. An id that leaves through a restore (§3.2) is `rejected`, by the
  requester. Ids removed by the server itself in the session's own transactions (`stream.cancel`, `stream.end`
  with no content, a stream's lease ending, `stop`, the session ending, §1.5–1.6) are `expired`, by no one
  (`by: null`); a person's reject, Clio's Stop included, stays `rejected`. A removal of an owner-only suggestion
  by someone other than its `actedFor` is undone and judged as nothing (see "Who").
- **Outcomes.**

  | Outcome | When | `by` | Recorded with the token of |
  |---|---|---|---|
  | `accepted` | A person's accept, not followed by their edit of it | The person | The person |
  | `edited` | A person's implicit accept (they edited it) | The person | The person |
  | `rejected` | A person's reject (or Stop, or deleting it) | The person | The person |
  | `rejected` | A restore removed it (§3.2) | The requester | A writer |
  | `expired` | The server removed it | null | A writer |

- **Recording.** For each outcome the server sends `suggestion` to the owning agent session (§1.7), if it is still
  connected, and records it in Gaia: `POST /api/v1/docassistdecision`
  `{docassistId: requestId, docId, projectId, suggestionId, outcome}` with the token in the table (Gaia Docs
  D-003; "a writer" is a writer of the doc, connected ones first). Gaia keeps one row per request and suggestion:
  a duplicate (422) is ignored. Any other failure (Gaia down, a refused token) is logged with the ids and the
  status only, never the reason text, and not retried; the doc is never affected.
- **Rejection reason.** A person may say why they rejected a suggestion, so the agent can learn from it. The editor
  sends, after the reject, the stateless message `{"type": "decision.reason", "suggestionId": "s_…", "reason": "…"}`
  on the same connection. `reason` is trimmed and must be 1 to 500 characters. The server takes it only for a
  suggestion whose rejection it detected from an update of this connection in the last 60 seconds, and only the
  first one for that suggestion. It then sends the owning agent session a second `suggestion` message for the
  id, the same `state` and `by` plus `reason`, and adds `reason` to the decision recorded for the request
  (`PATCH /api/v1/docassistdecision/<id>` `{reason}`, with the same person's token). It
  never changes the doc. Anything else (not JSON, a missing or invalid field, an unknown, accepted or someone
  else's suggestion, a late or repeated reason) is ignored, with no reply. The server never logs the reason
  text.

### 2.4 `schemaVersion`

- **Stored** in the Y.Doc, in the Y.Map `meta`, key `schemaVersion` (an integer), so it travels with the state in
  `Doccontent` and `Docversion`. This schema is version **2**; a state without the key is version 0 (documents
  from before block ids and proposed blocks), and version 1 has no diagram block.
- **On load, the server** compares it with the package's version:
  - **lower**: it runs the package's migrations in order in one transaction before the first client syncs
    (0 → 1: normalize block ids, §2.1; 1 → 2: mermaid code blocks become diagram blocks, §2.1a), sets `schemaVersion` and saves;
  - **higher** (state written by a newer schema): it does not load the doc; clients are closed with
    `4409 schema too new` (the client does not reconnect: the Hocuspocus provider 2.15 would, so the client stops it,
    see `collab/README.md`) and agents get `schema_version`; nothing is saved;
  - equal: nothing to do.
- **On connect**, the server sends each person `{"type": "schema", "version": 2}`. An editor whose package
  version differs opens the doc read-only and asks the user to reload Prometheus (a newer build) instead of
  editing with another schema. Agents send their version in `hello` (§1.1).
- A schema change that changes what is stored raises the version and ships a migration in the package; the
  collab server and Prometheus deploy the new package together.

---

## Part 3 — Versions and restore (D-028)

### 3.1 When the server takes a version

Each version is a full snapshot of the Y.Doc (`Y.encodeStateAsUpdate`, base64), written to Gaia's `Docversion`
(Gaia Docs D-006) with a writer token, as `Doccontent` is (README "Persistence", same writer rotation and retry).

| Kind | Taken |
|---|---|
| `auto` | After `COLLAB_VERSION_IDLE_MS` (default 5 min) without changes, and when the last client leaves, if the doc changed since its last version |
| `named` | When a person with write access sends `{"type": "version.name", "name": "…"}` (≤ 200 characters); the reply is `{"type": "version.named", "versionId": "…"}` or `{"type": "version.failed", "code": "…"}` |
| `checkpoint` | When an agent session opens, before `ready` is sent, if the doc changed since its last version; otherwise the last version is reused. Its id is `ready.checkpointVersionId` (§1.2) |
| `restore` | Right after a restore is applied (§3.2) |

The write is two steps: the server first creates the snapshot as a `Docversionstate` (`docId`, `projectId`,
`state`, `byteSize`) and then the `Docversion` that lists it (`stateId`); Gaia copies `byteSize` from the state
row. If the second step fails, the retry reuses the saved `Docversionstate` instead of writing a second one.

Fields the server writes: `docId`, `kind`, `name` (named only), `state`, `byteSize` (length of the base64 state),
`schemaVersion`, `requestId` (checkpoint: the `Docassist` id), `restoredFromId` (restore). The author is the
token's user (Gaia's `createdUser`); for a named version and a restore that is the person who asked. Thinning and
retention are Gaia's (D-006). A version save that fails is retried like a content save and never blocks editing; a
checkpoint that cannot be saved refuses the agent session (`checkpoint_failed`, close `4503`), since agent work must have a way back.

### 3.2 The restore message

From a person's connection (stateless):

```json
{"type": "restore", "versionId": "<Docversion id>", "ref": "<client-made id>"}
```

The server:

1. refuses unless the connection has write access and the doc is not locked (`forbidden`, `doc_locked`);
2. reads `GET /api/v1/docversion/<versionId>` with that connection's token; it must exist and belong to this doc
   (`not_found`), and its `schemaVersion` must not be higher than the server's (`schema_version`; a lower one is
   migrated as in §2.4);
3. takes an `auto` version of the current state if it changed since the last version, so the restore can itself
   be undone from history;
4. applies the restore as a **minimal diff** from the live editor fragment to the version's, in one Yjs transaction
   with origin `restore`: the version's content is diffed onto the live `default` fragment so unchanged
   nodes are kept (y-prosemirror's fragment update does this; it is not a direct dependency of `collab/` today,
   so adding it needs approval when this is built), so clients keep their connection, their cursor where its text
   survives and their undo history, and see the restore as one edit. Notes (`notes`) and `meta` are not restored;
5. takes a `restore` version of the result (`restoredFromId` = `versionId`);
6. answers the requester `{"type": "restore.result", "ref": "…", "ok": true, "versionId": "<restore version id>"}`
   (or `"ok": false, "code": "forbidden|doc_locked|not_found|schema_version|failed"`) and sends every client
   `{"type": "restored", "versionId": "…", "by": "<user id>"}`.

Agent sessions see the restore in `changes` (`origin` `restore`); their leases on blocks it removed end
(`lease.ended`, `restored`), and their suggestions it removed count as `rejected`. Restores are saved to
`Doccontent` like any edit.

---

## Open points for the other repos (not decided here)

- **Gaia**: a `Docassist` an agent token can read, with `docId`, the agent user, `requestedBy` and an open/closed
  state (D-008); the `Docversion` resource with the fields of §3.1 and `docversion.get` / `create` for writers
  (D-006). Suggestion outcomes are recorded in `Docassistdecision` (built, agaia-5412; §2.3 "Recording").
- **Ares (Clio)**: render its markdown output to ProseMirror JSON for `content`; keep the gate's duplicate and
  pending checks against `snapshot.suggestions`; accept the `edited` and `expired` states of `suggestion` (§1.7).
- **Prometheus**: the schema package, the `proposedBlock` node view with accept and reject (each its
  own transaction, and the implicit accept on edit: the accept and the edit must be two updates, sent in that
  order, for the server to tell `edited` from `accepted`), the `decision.reason`, `version.name` and `restore`
  messages, and read-only on a schema mismatch.
- **Collab server**: an agent working on a doc with no person connected (`no_writer`) needs a writer token of
  its own and is out of scope until Gaia decides one.
