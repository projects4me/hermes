# Hermes decisions

Agreed relay decisions for Hermes. Gaia publishing and Prometheus handlers
are out of scope here.

| Field | Value |
|-------|-------|
| Status | Accepted |
| Scope | Hermes ingest, socket auth, intents, and rooms |
| Primary code | `src/http/`, `src/socket/`, `src/intents/`, `src/contract/`, `src/auth/` |

---

## How to use this file

- Add a new decision whenever relay behavior is agreed or changed.
- Record Hermes-owned choices only (what to accept, how to authenticate,
  how to join rooms). Publish *when* and screen *who applies* belong in
  Gaia / Prometheus.
- Mark open questions separately so they are not treated as settled policy.

---

## Architecture decisions

### D-001 — Hermes is a locked relay

| | |
|---|---|
| Status | Accepted |
| Decision | Hermes validates envelopes, authenticates sockets, maps intents to rooms, and emits `domain:event`. It does not know issues, boards, or comments, and it does not persist events. |
| Rationale | Persist and authorization stay in Gaia. UI application stays in Prometheus. The relay must stay replaceable without carrying domain knowledge. |
| Implications | Controllers in Gaia never emit Socket.IO events. Prometheus never names Hermes rooms. Do not add an event store or domain model layer here. |

### D-002 — Two authentication doors

| | |
|---|---|
| Status | Accepted |
| Decision | `POST /publish` authenticates with `HERMES_SECRET` (`X-Hermes-Secret` or Bearer shared secret). Socket handshakes authenticate the client's OAuth access token with one Gaia introspection call, `POST /api/v1/introspect` (Gaia D-065), made with Hermes's own service token (D-019) and the handshake token in the form field `token`. The socket session is `sub` (user id), `actorType`, `serviceKind`, `projectIds` and `exp` from the answer (`src/auth/gaia-session.js`). User and agent tokens open a socket, delegated agent tokens (`act` set) included; runtime service tokens (`actorType: service`, `serviceKind: runtime`) open a runtimes socket (D-020); every other service token is refused (`src/auth/socket-session-policy.js`). An inactive answer, an answer without an actor type or an `exp`, a token already past its `exp`, a refused service token and an unreachable Gaia are all `unauthorized`. A socket is disconnected (`io server disconnect`) when its token's `exp` passes (`src/socket/expiry.js`, counted in `auth.expired`); the client opens a new socket with its refreshed token. |
| Rationale | Ingest is server-to-server. Socket sessions are user or agent sessions. One credential for both would let a browser publish, or force Gaia to send a user token as a machine secret. One introspection call with Hermes's own token replaces `GET /api/v1/user/me` plus a membership query made with the user's token, gives the actor type, so agents and services can be told apart, and gives the token's expiry, so no socket outlives its token. |
| Implications | Do not send the current user's access token as the publish credential. Do not treat removing query-string socket tokens as a reason to drop the shared-secret header. Without a service token (identity off, or not yet enrolled or approved) every handshake is refused and Gaia is not called: socket auth needs `HERMES_CREDENTIAL_FILE` (D-019), so both local compose services set it. A token revoked before its `exp` keeps an open socket until `exp`, and a new handshake may be served from the cache until the entry expires (D-012); live revocation is out of scope. Runtime service tokens subscribe only to the runtimes scope (D-020). |

### D-003 — Event names are an allowlist

| | |
|---|---|
| Status | Accepted |
| Decision | Publishable names live in `EVENT_ALLOWLIST` (`src/contract/names.js`). Both `POST /publish` and `intents:set` refuse anything outside that list. |
| Rationale | Unknown names must not create rooms or reach browsers. The list documents the contract in this repo and must stay in lockstep with Gaia `EventNames`. CI enforces it: `scripts/check-event-registry.js` compares `EVENT_ALLOWLIST` and `USER_SCOPED_EVENTS` with Gaia's `docs/generated/events.json` (enabled, hermes channel, user scope). |
| Implications | Adding a live event requires this allowlist plus the matching Gaia `EventNames` entry. A name Prometheus registers but Hermes does not allow is rejected here. |

### D-004 — Room keys are internal composite rooms

| | |
|---|---|
| Status | Accepted |
| Decision | Fan-out uses `v1:intent:<encodedProjectId>:<eventName>`. Clients send `{ projectId, eventName }` only. Gaia never names Socket.IO rooms. |
| Rationale | Room strings are a routing implementation. Exposing them would couple Gaia and Prometheus to Socket.IO topology and make user-scoped `user:<id>` keys a public contract. |
| Implications | Do not accept a `rooms` array on ingest. Do not return room keys as something clients should join by name. `POST /publish` may echo the room in its JSON for operators only. |

### D-005 — Intents are a full snapshot with a rising revision

| | |
|---|---|
| Status | Accepted |
| Decision | Every `intents:set` replaces the socket's rooms from the submitted set. `revision` must be a nonnegative integer greater than the last accepted revision on that socket. A new connection starts at revision `-1` with no rooms. |
| Rationale | Deltas would desync on dropped acks. Reconnect creates a new socket, so the previous snapshot is gone. A rising revision lets the client ignore stale acks. |
| Implications | The client must resend its current set after reconnect. An empty accepted set leaves the socket in no intent rooms. Stale revisions are rejected with `stale_revision` and do not change rooms. |

### D-006 — Intent state is per Socket.IO connection

| | |
|---|---|
| Status | Accepted |
| Decision | Rooms and revision belong to the socket, not the user. Closing a tab (or any disconnect) removes that socket from every composite room. |
| Rationale | Two tabs for one user can register different screens. Sharing rooms by userId would leak one tab's subscriptions onto another. |
| Implications | Do not restore intents from a user-level cache on reconnect. Two sockets for the same user receive only the events each registered. |

### D-007 — Validate fully, then join before leave, serialized per socket

| | |
|---|---|
| Status | Accepted |
| Decision | `evaluateIntentSet` does not change rooms. After a snapshot is accepted, `replaceIntentRooms` joins new rooms then leaves obsolete ones. `intents:set` handlers run on `socket.data.intentQueue` so two rapid revisions cannot both validate against the same prior state. |
| Rationale | Applying a partially validated set, or leaving before joining, would drop events. Concurrent snapshots finishing out of order would leave the socket on the wrong rooms. |
| Implications | Room replacement is the only mutation after a successful evaluate. A `room_update_failed` ack means the previous rooms still stand. |

### D-008 — Apply the authorized unique subset

| | |
|---|---|
| Status | Accepted |
| Decision | A valid, non-stale snapshot is applied for every intent that is authorized and not a duplicate. Unauthorized intents are `project_not_authorized`. Duplicate `(projectId, eventName)` pairs are `duplicate_intent`. Both go in `rejected`; the rest go in `accepted` and become the new rooms. |
| Rationale | One bad intent in a screen's snapshot must not wipe the socket's other subscriptions. Deduping keeps a composite room joined once. |
| Implications | An ack can contain both `accepted` and `rejected`. If every intent is rejected, the socket's rooms become empty. |

### D-009 — User-scoped events reuse `projectId` as `user:<userId>`

| | |
|---|---|
| Status | Accepted |
| Decision | `notification.created` requires `projectId === 'user:' + socketUserId`. There is no separate `scope` field. Other events require `projectId` in the socket's Gaia memberships. |
| Rationale | Composite rooms already key on `(projectId, eventName)`. Reusing the field routes only to that recipient without a contract change. |
| Implications | A socket cannot subscribe to another user's notification room. Replacing this with a dedicated `scope` field is a cross-repo contract change, not a Hermes-only fix. |

### D-010 — Closed contract: extra fields rejected, version 1, at most 100 intents

| | |
|---|---|
| Status | Accepted |
| Decision | Envelopes and `intents:set` bodies reject unknown keys. `schemaVersion` / `protocolVersion` must be `1`. An `intents` array may have at most 100 items. |
| Rationale | Extra fields would let callers smuggle routing or payload the other side does not understand. A cap bounds room churn per snapshot. |
| Implications | Adding a field is a versioned contract change. Hermes does not silently ignore unknown envelope keys. |

### D-011 — Socket token from `auth.token`, then Bearer header

| | |
|---|---|
| Status | Accepted |
| Decision | Handshake credentials come from Socket.IO `auth.token`, then `Authorization: Bearer`. Query-string tokens are not accepted. |
| Rationale | Tokens in the URL leak to logs, proxies, and Referer. Prometheus already sends `auth.token`. |
| Implications | A client that only puts the token in `?token=` is unauthorized. Do not reintroduce query-string auth. The handshake token is the one introspected (D-002) and the socket lives until that token's `exp`: a client that refreshes its token must open a new socket with it, since a running socket's credentials cannot change. |

### D-012 — Gaia session lookups are cached

| | |
|---|---|
| Status | Accepted |
| Decision | Active introspection answers (D-002) are cached by token with `AUTH_CACHE_TTL_MS` (default 5 minutes) and `AUTH_CACHE_MAX_ENTRIES` (default 1000). An entry expires at the TTL or at the token's `exp`, whichever comes first, and a session already past its `exp` is not stored. Inactive answers are not cached. Expired entries are dropped; the oldest entry is evicted when the cache is full. |
| Rationale | Every socket handshake would otherwise hit Gaia introspection. Reconnect storms would amplify that. Bounding entries by `exp` means the cache never accepts a token Gaia would call expired. |
| Implications | Membership changes and revocations can take up to the TTL to affect new sockets. Cache misses still fail closed (`unauthorized`) when Gaia is down, Hermes has no service token, or the token is not active. |

### D-013 — Ingest is fail-closed; valid envelopes emit even with zero subscribers

| | |
|---|---|
| Status | Accepted |
| Decision | Bad secret → 401. Invalid envelope → 400. A valid envelope is emitted on the matching room and returns 200 even when that room has zero subscribers (logged and counted as `zeroSubscribers`). |
| Rationale | Hermes must not accept garbage. Zero listeners is a normal case (no matching screen open), not a publish failure. REST fail-open on Hermes HTTP errors is Gaia's decision, not this server's. |
| Implications | Do not 404 or 5xx a valid publish because nobody is listening. Do not swallow invalid envelopes as 200. |

### D-014 — Two compose services so live tests do not retarget daily-dev

| | |
|---|---|
| Status | Accepted |
| Decision | `hermes` listens on `:9000` and authenticates against OG Gaia `:8080`. `hermes-test` listens on `:9001` and authenticates against `gaia-test` `:8081`. |
| Rationale | Api-tester live mode must not retarget the main Hermes `GAIA_URL`. Mixing test tokens with the daily-dev relay would join test sockets to production-dev rooms. |
| Implications | Gaia-test publishes to `:9001`. Prometheus / daily Gaia use `:9000`. Do not point the main Hermes `GAIA_URL` at `gaia-test` for live coverage. |

### D-015 — Tests are in-process Node tests with a stub Gaia loader

| | |
|---|---|
| Status | Accepted |
| Decision | Hermes tests run with `node --test` against `createHermesApp` and a stub `loadSession`. They do not start Gaia, Prometheus, or Docker compose. |
| Rationale | Gaia already covers publish rules and real REST→Hermes wiring via PHPUnit and api-tester `--mode live`. Prometheus covers screen consumption with Mirage + Fake Hermes. Duplicating those stacks here would couple this repo's CI to siblings. |
| Implications | Do not require `gaia-test` or Ember for `npm test`. Socket auth in tests is a fake `{ userId, actorType, projectIds, expiresAt }`, or the in-process stub Gaia's introspection endpoint (`tests/support/stub-gaia.js`) behind the real loader. Operator detail: `architecture.md` § Testing. |

### D-016 — Idea events are project-scoped allowlist entries

| | |
|---|---|
| Status | Accepted |
| Decision | `EVENT_ALLOWLIST` adds six idea events: `idea.created`, `idea.updated`, `idea.message.created`, `idea.plan.created`, `idea.plan.status.changed`, `idea.planissue.created`. They are project-scoped like the issue events: `projectId` is the idea's project and intents are authorized by project membership. `meta.ideaId` identifies the idea; the envelope is unchanged. |
| Rationale | Gaia publishes idea activity so Prometheus and Talos can react to messages, plans and created issues. Reusing the project scope and the existing `meta` object keeps the closed contract and the membership check as they are. |
| Implications | None of them is in `USER_SCOPED_EVENTS`. Gaia `EventNames` must carry the same six names. Agents have no publish path, and `idea.agent.progress` is not allowlisted. |

### D-017 — `workflow.agent.run.requested` is a user-scoped event

| | |
|---|---|
| Status | Accepted |
| Decision | `EVENT_ALLOWLIST` and `USER_SCOPED_EVENTS` add `workflow.agent.run.requested`. Like `notification.created` (D-009), its `projectId` is `user:<agentUserId>`, so only a socket authenticated as that agent can subscribe. The envelope is unchanged: `resource` is `{ type: 'workflowRun', id: <runId> }` and `meta` carries `workflowId`, `stepId`, `entityType` and `entityId`. |
| Rationale | Gaia asks an agent's runtime to execute a workflow step. Routing it through the user scope delivers it to that agent only, without a new scope field. Carrying ids only keeps prompts and secrets off the relay; the runtime fetches the step from Gaia with its own session. |
| Implications | The event must never carry a prompt, step input or credentials; Hermes does not inspect `meta`, so this is Gaia's publishing rule. Gaia `EventNames` must carry the same name. Project-scoped intents for it are rejected. Gaia also publishes it to the runtimes scope for delegable agents (D-020). |

### D-018 — Timing-safe ingest secret and no default secret outside local dev

| | |
|---|---|
| Status | Accepted |
| Decision | `/publish` compares the shared secret with `crypto.timingSafeEqual` on equal-length buffers; a different length is rejected without comparing. `loadConfig` uses the `hermes-dev-secret` default only when `NODE_ENV` is `development` or `test`. Any other value fails at startup without `HERMES_SECRET`, and also with `HERMES_SECRET=hermes-dev-secret`. The secret is never logged. |
| Rationale | `!==` leaks timing, and the default applied to every non-production environment (staging, typos in `NODE_ENV`). This hardens the shared secret until Hermes has a service identity. |
| Implications | Staging and similar environments must set a real `HERMES_SECRET`. Replacing the shared secret is out of scope. |

### D-019 — Hermes keeps its own Gaia service identity in a credential file

| | |
|---|---|
| Status | Accepted |
| Decision | Hermes gets its own identity from Gaia as a service client of kind `hermes`. When `HERMES_CREDENTIAL_FILE` is set and the file is missing, Hermes enrolls through Gaia's `serviceenrollment` resource (Gaia's "Services enroll themselves" decision): with `GAIA_ENROLLMENT_TOKEN` the request is approved at once (Gaia D-070); without one, Hermes logs the user code once for an admin to approve, then polls until the secret is delivered. It stores `{clientId, clientSecret, serviceClientId, secretIssuedAt}` in that file, written to a new temp file created with mode 600, synced and renamed (mode 600 has no effect on Windows), so restarts need no new enrollment. On every start it gets a client_credentials token, refreshes it at 80% of its lifetime, and rotates its secret once the secret is 7 days old (Gaia D-068, `PATCH /api/v1/serviceclient/{serviceClientId}`), storing the new secret at once, inside Gaia's 10-minute grace for the old one. Gaia calls go through `src/auth/gaia-identity-client.js` (on the HTTP transport `gaia-http.js`, shared with the socket-auth gateway `gaia-session.js`), the file through `credential-store.js`, timers and retries through `retry-scheduler.js`, and `service-identity.js` decides when to call them. Hermes stops its timers on SIGTERM and SIGINT. Without `HERMES_CREDENTIAL_FILE` the identity is off. |
| Rationale | No service secret is copied by hand: it goes from Gaia straight to Hermes. The file is Hermes's own configuration (who it is), not domain storage: it holds no events, users or projects, so Hermes stays a relay (D-001). Keeping the identity opt-in stops every local Hermes from filing enrollment requests before anything uses the token. |
| Implications | Enrollment, token and rotation failures never stop the relay: they are logged (status codes only) and retried in the background after `HERMES_IDENTITY_RETRY_MS`, or after a 429's Retry-After. The enrollment token is single use, so only the first attempt sends it; later attempts fall back to approval by user code. A delivered or rotated secret is kept in memory and its save retried until the file has it, so a failed save never leads to a second enrollment. Polling waits a 429's Retry-After, treats network and 5xx errors as still pending, ends on any other 4xx, and gives up on a request after 16 minutes (Gaia's requests live 15). The poll token travels in the query string because Gaia's contract puts it there; it lives 15 minutes and only polls one request, and Hermes never logs request URLs. The secret, tokens and poll token are never logged; the user code appears once. A credential that Gaia refuses (client disabled, secret lost after the grace period) keeps being retried; the operator deletes the file to enroll again. A credential stored without `serviceClientId` still gets tokens but is not rotated. Gaia returns `serviceClientId` on the delivering poll since agaia-4408. Socket auth introspects handshake tokens with this token (D-002, ah-4396), so with the identity off every socket handshake is refused. |

### D-020 — Runtime service tokens take `workflow.agent.run.requested` on the `runtimes` scope

| | |
|---|---|
| Status | Accepted |
| Decision | `RUNTIMES_SCOPE` is `runtimes` and `RUNTIME_SCOPED_EVENTS` is `{ workflow.agent.run.requested }` (`src/contract/names.js`). Like D-009 and D-017 the scope rides in `projectId`: `/publish` accepts `projectId: 'runtimes'` for the runtime-scoped events only and rejects it (400 `invalid_event`, `/projectId`) for every other event. A socket whose introspection answer is `actorType: service` with `serviceKind: runtime` may open a socket (`isRuntimeSession` in `src/auth/socket-session-policy.js`); it has no user id. Such a socket may set only `{ projectId: 'runtimes', eventName: <runtime-scoped event> }`; every other intent (project, user scope, or another event on `runtimes`) is rejected as `project_not_authorized`. User and agent sockets, delegated agent tokens with `serviceKind: runtime` included, are rejected on the `runtimes` scope. Service tokens of any other kind still cannot open a socket. |
| Rationale | Talos runtimes take run requests for every delegable agent on one socket instead of one socket per agent. Reusing `projectId` as the scope keeps the closed envelope and the composite rooms unchanged (D-009). Keying on the introspected `actorType` and `serviceKind` keeps Gaia the authority on who is a runtime, and allowing a runtime nothing else keeps a service token off project and user data. |
| Implications | Gaia publishes the same envelope twice for a delegable agent: to `user:<agentUserId>` (D-017) and to `runtimes` (agaia-4394); the contract changes merge together. Every runtime socket receives every runtime request: which runtime takes a step is Gaia's claim, not Hermes routing (per-runtime routing is out of scope). The event still carries ids only (D-017). Prometheus never uses this scope. |

---

### D-021 — `user.access.changed` re-checks that user's sockets

| | |
|---|---|
| Status | Accepted |
| Decision | `EVENT_ALLOWLIST` and `USER_SCOPED_EVENTS` add `user.access.changed` (Gaia live-updates D-011, agaia-4393). Gaia publishes it with `projectId` `user:<userId>`, `resource` `{ type: 'user', id: <userId> }` and empty `changes` after an account status change (after the session revocation), and after a membership is created or deleted. `POST /publish` emits it like any user-scoped event (D-009), then starts a re-check without holding Gaia's request (`src/socket/access-recheck.js`): Hermes evicts the user's cached sessions and introspects each of the user's sockets again with the token from its handshake, queued behind that socket's `intents:set` work. A socket whose token is not accepted any more (D-002 policy), whose introspected user differs, or whose re-check fails (Gaia unreachable) is disconnected (`io server disconnect`). Any other socket gets the new project ids and its accepted intents are re-applied (`src/intents/reauthorize.js`): it leaves the rooms of projects it is no longer a member of, and its revision is kept. The fresh session is cached. |
| Rationale | Hermes checks access at connect and caches it (D-012), so removed members and disabled users kept receiving events. Gaia owns access, so it only says *whose* access changed and Hermes asks Gaia for the new access instead of trusting a payload. The issue asked for the event not to reach clients; it is delivered to the user's own sockets anyway, because Gaia's merged `hermes.expect` live cases (agaia-4393) subscribe to it to observe the publish, and the payload carries only the user's own id, so a client may use it to refresh what it shows. Disconnecting on a failed re-check fails closed: the client reconnects and its handshake asks Gaia. |
| Implications | Gaia `EventNames` carries the same name. Project-scoped intents for it are rejected. Role changes are out of scope (they don't change what Hermes routes). A missed event (Hermes down, fail-open publish) leaves cached access until the cache TTL or token expiry. Membership additions are picked up for later `intents:set` snapshots; Hermes does not join rooms the client did not ask for. `/health` reports the `access` counters (`events`, `socketsRechecked`, `socketsDisconnected`, `intentsDropped`, `failures`). |

### D-022 — `doc.created`, `doc.updated` and `doc.deleted` join the allowlist

| | |
|---|---|
| Status | Accepted |
| Decision | `EVENT_ALLOWLIST` adds `doc.created`, `doc.updated` and `doc.deleted` (ah-4530, Gaia idea "Docs"), in the same order as Gaia `EventNames`. They are project-scoped like the issue and idea events: `projectId` is a project id, `resource` is `{ type: 'doc', id: <docId> }`, and `doc.updated` carries the changed field names in `changes` (ids and names only, no values). `POST /publish` emits them to the rooms of members whose `intents:set` names them. Any other `doc.*` name is still rejected as an unknown event (400). |
| Rationale | Docs lists and open doc pages update live on create, rename, lock and delete. Gaia owns the domain and publishes; Hermes only accepts the names (D-003). The envelope is unchanged, so no field is added. |
| Implications | Gaia `EventNames` carries the same names; the contract changes merge together. Doc content traffic is out of scope: it goes through the collab server, never through Hermes. |

---

### D-022 — The Docs collab server lives in `collab/` as a separate process

| | |
|---|---|
| Status | Accepted; its access rule is amended by D-032 |
| Decision | Projects4Me Docs co-editing runs on a Hocuspocus server in `collab/`: its own `package.json`, entrypoint (`collab/server.js`), Dockerfile, compose service (`collab`, port 1234) and tests. It shares no code or dependencies with the relay: nothing in `collab/` imports from `src/` and nothing in `src/` imports from `collab/`. It holds each doc's Yjs document and awareness in memory only, for document name `doc:<docId>`, and persists only through Gaia's `Doccontent` resource (Gaia Docs D-002 to D-004), with the connected users' own OAuth tokens. A client may open a doc when its token's user may `doc.get` and Gaia shows them the doc; the connection is read-only when the user may not `doc.update` or the doc is `locked` (how a permission is resolved: D-032), and the server drops updates from read-only connections. The rules D-001 to D-021 apply to the relay (`src/`) and are unchanged. Detail: `collab/README.md`. |
| Rationale | A Yjs document must be held in memory, merged and saved, which the relay must not do (D-001: no domain logic, no storage; D-002: browsers never publish). A separate process in its own folder keeps the relay locked while reusing this repo's CI and review, and can move to its own repo by moving the folder. |
| Implications | The root `npm test` also installs and runs `collab/` tests. The relay image ignores `collab/` (`.dockerignore`), so it is unchanged. Tokens and document content are never logged. A failed save is logged and never stops the process; the save before a doc is unloaded is retried, then the doc is unloaded with an error log. Writer tokens are not refreshed while connected. One instance only: documents are not shared between instances. Access changes while connected, agents as server-side peers, version snapshots and comments are out of scope. `collab/` moves to its own repo when it takes on agents or export, or when its releases start to clash with the relay's. |

### D-023 — Gaia tells the collab server about access changes through a secret internal endpoint

| | |
|---|---|
| Status | Accepted |
| Decision | The collab server (D-022) takes `POST /internal/docs/:docId/access` with body `{reason: locked\|unlocked\|deleted\|access}` on its own HTTP port, from Gaia only. Gaia authenticates with a shared secret, `COLLAB_SECRET`, in header `X-Collab-Secret`; the server compares SHA-256 digests of both with `crypto.timingSafeEqual` and answers 401 without it, 400 for another reason and 202 otherwise. As in D-018, the `collab-dev-secret` default applies only when `NODE_ENV` is `development` or `test` (or unset); anywhere else startup fails without a real secret. On a call the server re-checks every connection to `doc:<docId>` with that connection's own token (the connect checks of D-022), one re-check per doc at a time, and makes it read-only or editable, or closes it when Gaia refuses the token. When Gaia cannot answer, a `locked`, `deleted` or `access` call makes the connection read-only (fail closed). It tells clients through stateless JSON messages (`access`, `deleted`, `unsaved`, `saved`) and close codes, listed in `collab/README.md`. Incoming messages are limited in size (`COLLAB_MAX_UPDATE_BYTES`, 512 KB) and document plus awareness updates in rate per connection (`COLLAB_MAX_UPDATES_PER_SECOND`, 60); a browser `Origin` must be in `COLLAB_ALLOWED_ORIGINS` when that is set. A failed save is retried with back-off, and clients are told after 2 minutes of failures. |
| Rationale | Without it, a locked or deleted doc keeps taking edits in memory from people who have it open, and they spread to the others while Gaia refuses to save them. Gaia is the only authority on access, so the call only triggers a re-check and never carries the answer: a leaked secret can make the server ask Gaia again, not change anyone's access. A shared secret matches the relay's `/publish` (D-018) until services have their own identities. |
| Implications | This replaces D-022's "access changes while connected are out of scope". Gaia must send the secret, and call the endpoint after a lock, unlock, delete or access change has been committed. A token that expired since connect is refused at the re-check, so that connection is closed (`access lost`) and the client reconnects with a fresh token. Updates dropped while a connection was read-only are not recovered. Per-doc sharing changes and more than one instance remain out of scope. The secret is never logged. |

---

### D-024 — Service tokens take service-scoped events on `service:<serviceKind>`

| | |
|---|---|
| Status | Accepted |
| Decision | `EVENT_ALLOWLIST` adds `search.semantic.changed`, and `SERVICE_SCOPED_EVENTS` maps a service kind to the events it may take: `ares` → `{ search.semantic.changed }` (`src/contract/names.js`, ah-4657, Gaia idea "Semantic Search"). Like D-009 and D-020 the scope rides in `projectId`, as `service:<serviceKind>`. `/publish` accepts a `service:` projectId only when it names a mapped kind and the event is one of that kind's events, and accepts a service-scoped event only on such a scope; anything else is 400 `invalid_event` at `/projectId`. A token whose introspection answer is `actorType: service` with a mapped `serviceKind` may open a socket (`socketServiceKind` in `src/auth/socket-session-policy.js`, which also covers runtimes: the socket keeps one `serviceKind`, `runtime` for D-020), checked through the same introspection call and session cache as every socket (D-002, D-012); it has no user id. Such a socket may set only `{ projectId: 'service:<its kind>', eventName: <its kind's event> }`; every other intent (project, user scope, `runtimes`, another kind's scope) is rejected as `project_not_authorized`. User, agent and runtime sockets, delegated agent tokens with a mapped `serviceKind` included, are rejected for every service scope and every service-scoped event, whatever their memberships. Service tokens of an unmapped kind still cannot open a socket. The access re-check (D-021) keeps a service socket's own intents and disconnects a socket whose introspected service kind changed. |
| Rationale | Ares indexes records of every project for semantic search; joining every project would need a membership in each and break the 100-intent cap (D-008, D-010). The request (from Gaia, idea "Semantic Search") proposed a separate introspection path for tokens with no user; Hermes already introspects every socket token with its own service token (D-019, D-020), so it is adapted to reuse that path, and only the policy and the scope are new. A scope per kind generalises D-020 without moving runtimes: `runtimes` stays as it is. Keying on the introspected `actorType` and `serviceKind` keeps Gaia the authority on who is a service, and allowing a service socket nothing else keeps a service token off project and user data. |
| Implications | Gaia `EventNames` carries `search.semantic.changed` and publishes it with `projectId: 'service:ares'`; the contract changes merge together. The event carries ids only, like every event: Ares reads the record from Gaia. Every Ares socket receives every such event. Adding a service-scoped event or kind is an ADR entry plus a `SERVICE_SCOPED_EVENTS` change. Prometheus never uses service scopes. Other service events are out of scope. |

---

### D-025 — `user.mentioned` is a user-scoped event

| | |
|---|---|
| Status | Accepted |
| Decision | `EVENT_ALLOWLIST` and `USER_SCOPED_EVENTS` carry `user.mentioned` (`src/contract/names.js`; the entry landed with the registry drift check, ah-4643). Gaia publishes it (agaia-4648) with `projectId` `user:<mentionedUserId>` and ids only: `mentionId`, `relatedTo`, `relatedId`, `projectId`, `actor`. Only that user's sockets may subscribe: a project-scoped or another user's `user:` intent is rejected like any user-scoped event (D-009). |
| Rationale | A mention concerns one person, so it must not reach every project member. Reusing the user scope keeps the access rule in one place. |
| Implications | The contract change is the external request from Gaia's Event Registry idea; the drift check against Gaia's `events.json` covers the name. Clients load the mention by id from Gaia. |

---

### D-026 — `workflow.run.finished` is a project-scoped event

| | |
|---|---|
| Status | Accepted |
| Decision | `EVENT_ALLOWLIST` carries `workflow.run.finished` (`src/contract/names.js`, ah-4652, Gaia issue agaia-4651). It is a plain project event: `projectId` is the run's project id, so `/publish` and socket intents treat it like `issue.created` (member check of D-008, no user, runtime or service scope). The payload carries ids only: `runId`, `workflowId`, `status`, `test`, `entityType`, `entityId`. |
| Rationale | Gaia publishes it when a workflow run completes or fails and clients of the project need to react. Project members already subscribe to project events through the member list, so no new scope or policy is needed; the request is accepted as written. The drift check against Gaia's event registry (ah-4643) keeps both lists in step. |
| Implications | Project members may subscribe; non-members get `project_not_authorized`. The name was already on the list through the registry sync, so this entry records the decision and the test pins its scope. |

---

### D-027 — Agents act on a doc through an intent API on the collab server

| | |
|---|---|
| Status | Proposed |
| Decision | An agent never sends raw Yjs updates and never joins a doc as a Yjs peer. It sends intents to the collab (doc) server (D-022, collab server): `propose` (a suggested change to blocks), `stream` (a proposal written out as it is generated), `note` (a review note on a block) and `stop` (end the agent's work on the doc). The server applies an intent only as suggestions (the `suggestionInsert` / `suggestionDelete` marks and the proposed block of D-029) and notes; an agent never changes accepted content, and only a person accepts or rejects a suggestion. Each intent carries a read-set hash of the blocks it read (by block id, D-029); the server refuses the intent when any of those blocks changed since. An agent may hold a lease on a region of the doc; the lease ends after a number of edits the server saw in that region, not after wall-clock time. Every suggestion and note records the agent that made it and the user it acted for (`source`, `authorId`, `actedFor`, `requestId`). |
| Rationale | Raw Yjs updates from an agent would merge straight into what people are typing, bypass the read-only checks of D-022 (collab server) and D-023, and leave no reviewable unit. Intents keep the server the only writer of agent changes, so it can check access, keep agent work to suggestions and stop stale work: a read-set hash refuses a change built on text that has since moved, and a lease counted in observed edits stays fair when the agent or the network is slow. Recording the agent and the user keeps every change attributable. |
| Implications | This replaces "agents as server-side peers" in the out of scope of D-022 (collab server). The intent messages, the hash, the lease rules and how an agent authenticates (delegated token for the user it acts for) are not decided by this entry: they are the proposed contract in `collab/docs/agent-intents-contract.md` (Part 1). The contract adds messages this entry does not name (`lease`, `lease.release`, the `snapshot`/`changes` feed, the editor's `decision.reason`); they are added to this Decision when the contract is agreed. It is to be agreed with the agent side (Clio in Ares) and Prometheus before the build. The relay (`src/`) is unchanged. Implementation is planned separately. |

---

### D-028 — The collab server takes versions and does restores

| | |
|---|---|
| Status | Accepted for versions (auto, named, restore) and restore, as built in `collab/` (contract §3.1, §3.2); checkpoint versions still proposed |
| Decision | The collab server saves versions of a doc as full snapshots to a new Gaia resource, `Docversion` (Gaia Docs D-006). It takes one when the doc goes idle, when the last client leaves, when a person names a version, and as a checkpoint before an agent starts work on the doc (D-027). A restore is applied by the server as a minimal diff from the live document to the chosen version, so it becomes one more change: connected clients keep their connection and their undo history, and see the restore like any other edit. |
| Rationale | The server holds the live document, so only it can take a consistent snapshot and apply a restore without dropping the people editing. Replacing the document state instead would force every client to reload and lose unsaved edits. Checkpoints before agent work give a way back from any agent change. |
| Implications | This replaces "version snapshots" in the out of scope of D-022 (collab server). Gaia owns `Docversion` (resource, access rules, retention); the collab server saves through it with the same tokens as `Doccontent`. When versions are taken and the `version.name` and `restore` messages with their replies (`version.named`, `restore.result`, `restored`) are set out in `collab/docs/agent-intents-contract.md` (Part 3) and built in `collab/`; checkpoint versions there are still proposed. The version list and the retention rules are Gaia's, agreed with Prometheus before the build. |

---

### D-029 — Prometheus and the collab server share one editor schema

| | |
|---|---|
| Status | Accepted for the shared schema and `schemaVersion` (the package, block ids, the proposed block node, the stored version, migration on load, the `schema` message and close code `4409`); accepting and rejecting proposed blocks (detected by the server from the doc, with the implicit accept on edit) and the editor's `decision.reason` message stay Proposed with D-027. |
| Decision | The Prometheus Docs editor and the collab server use the same schema package instead of two copies (today `collab/src/schema.js` mirrors the editor). The schema adds: a block id on every block, stable across edits; a node-level "proposed block" suggestion, for a block an agent proposes as a whole, beside the existing inline `suggestionInsert` / `suggestionDelete` marks; and a `schemaVersion` stored with the document state. |
| Rationale | Block ids let intents (D-027) name what they read and change, and let restores (D-028) diff by block. A proposed block covers additions that marks cannot express, such as a new table. One package removes the risk of the two copies drifting, and a stored `schemaVersion` lets the server and the editor refuse or migrate state written with another schema. |
| Implications | Block ids, the proposed block, accept and reject, and `schemaVersion` are proposed in `collab/docs/agent-intents-contract.md` (Part 2), which adds the editor's `decision.reason` and the `schema` messages, to be added to this Decision when the contract is agreed. The package is Deltos (`projects4me/deltos`); both repos consume it as a git dependency pinned to a tag. The collab server migrates a lower stored version on load, refuses a higher one (clients closed with `4409 schema too new`, nothing saved) and sends every client `{"type": "schema", "version": 1}` on connect (`collab/README.md`, Schema). The package is shared by the collab server and Prometheus, not by the relay, so the D-022 (collab server) rule that `collab/` and `src/` share no code still holds. Existing documents get block ids and a `schemaVersion` on first load. |

---

### D-030 — The collab server moves to its own repo once agent intents land

| | |
|---|---|
| Status | Proposed |
| Decision | The collab (doc) server stays in `collab/` for now and moves to its own repo once agent intents (D-027) land. This sets the trigger D-022 (collab server) named ("when it takes on agents"). It stays a macro service that can be turned off: without it Docs still has human-only collaboration. |
| Rationale | Agent intents, versions and the shared schema grow the doc server well beyond the relay, so its releases are likely to clash with the relay's. Moving it after intents land, not before, keeps one repo, CI and review while the design settles. Keeping it optional means Docs never depends on the agent stack. |
| Implications | Until the move, the rule of D-022 (collab server) holds: nothing in `collab/` imports from `src/` and the reverse. The move is its own issue. |

---

### D-031 — Hermes is Gaia's clock for named schedules

| | |
|---|---|
| Status | Superseded by D-044 |
| Decision | Hermes posts a tick for each named schedule at every interval boundary: `POST {GAIA_URL}/api/v1/scheduletick` with its service token (D-019) and `{"name", "slot"}` as JSON:API attributes, where `slot` is the boundary in UTC to the second (Gaia Schedules D-001). The names and default intervals are the allowlist `src/contract/schedules.js`, kept in step with Gaia's `app/metadata/schedules.php` (exported as `docs/generated/schedules.json`; CI runs `scripts/check-schedule-registry.js`), like the event allowlist. `HERMES_SCHEDULE_INTERVALS` may set a longer interval per name, a whole multiple of the default so every slot stays on Gaia's interval; an unknown name or another interval stops Hermes at start. Schedules are off with `HERMES_SCHEDULES=off` or without a service identity. The ticker (`src/schedules/ticker.js`) decides when; the gateway (`src/auth/gaia-schedule-client.js`) does the HTTP call. |
| Rationale | Gaia has periodic work and no cron; Hermes already runs all the time and holds a Gaia service token. A tick carries only a name and a slot, so D-001 holds: Hermes knows no domain logic and stores nothing. Posting the boundary as the slot makes every replica post the same tick, so Gaia's unique (name, slot) dedupes them without leader election. |
| Implications | Fail open: a tick that cannot be posted (no token yet, Gaia down or erroring) is logged with name, slot and status only and skipped, with no retry or replay; Gaia's handlers catch up on the next tick. A 409 (slot already recorded) is logged at debug. Ticks fire on boundaries only, so after a restart the first tick waits for the next boundary. The Hermes service client needs the `scheduletick.create` scope. Adding a schedule changes both allowlists together, with an ADR entry in Gaia's schedules decisions. |

### D-032 — The collab server resolves a permission without a row as allowed, as Gaia's permissive default

| | |
|---|---|
| Status | Accepted (ah-5393); amends D-022's access rule |
| Decision | The collab server reads `doc.get` and `doc.update` from `GET /api/v1/user/me?include=aclPermissions` as Gaia's default permissive mode does (Gaia rbac D-014): an explicit row decides (`1`, `2` or `true` allows, any other value denies; with rows from several roles, any allowing row allows), and an entity with no row is allowed. A client may open a doc unless `doc.get` is denied; the connection is read-only when `doc.update` is denied or the doc is `locked`. A `user/me` body without a user id, or whose `included` is not a list, allows nothing. The rule lives in `collab/src/permissions.js` and is used by the person check (`authenticator.js`, and so the access re-check) and the agent `hello` check. Agents follow the same rule as people, as they do in Gaia: an agent user's own token decides, and the agent is further bound to an open Docassist request for the doc (D-027). |
| Rationale | `aclPermissions` lists only stored rows (Gaia's `user_permissions` view), and Gaia and Prometheus both allow a missing row. Reading a missing row as denied refused users that Gaia serves the doc to, for example a role created before Docs existed, so the editor never appeared. Gaia stays the authority: the server reads the doc with the user's token and saves with a writer's own token. |
| Implications | Prometheus' acl service also allows a missing row, but for an entity with rows from several roles it reads the first row; collab follows Gaia, which enforces the request. Gaia's restrictive mode (missing rows deny) is not followed: with it on, a user without a `doc.update` row would get a writable connection whose edits reach other peers in memory, while Gaia refuses their saves. Following the configured mode is a follow-up. |

### D-033 — An agent session ends when its document unloads

| | |
|---|---|
| Status | Accepted (ah-5407); amends the agent intents contract (D-027), protocol version 1 |
| Decision | An agent session reads and writes the Y.Doc object it opened on. When Hocuspocus unloads that document (`afterUnloadDocument`, for example after the last person's connection closed on a missed ping or a reconnect), every ready session still on it ends with `stopped` reason `unloaded` and close `1000`; its streams end and its leases get `lease.ended` `stopped`. A session on the document loaded under that name now (the unload was called off because someone reconnected) stays. A `hello` whose doc unloads, or whose last writer leaves, while its checkpoint is taken is refused with the existing `no_writer`. The render and save paths ignore a document object that is no longer the loaded one. |
| Rationale | After an unload a reconnecting person gets a new Y.Doc, so a session left on the old one wrote into a document no one sees and no one saves, while answering `ok`. Ending in `afterUnloadDocument`, not `beforeUnloadDocument`, avoids killing sessions for an unload Hocuspocus then calls off; the document identity check makes the end exact. Moving a live session to the new document was turned down: its snapshot, read set hashes and leases belong to the old one. |
| Implications | `unloaded` is a new `stopped` reason (contract §1.2, §1.9); agents must handle it, Ares by opening a new session once a person is back (follow-up in A Ares). With no reader connected, the last writer leaving now unloads the doc and ends the session `unloaded` rather than leaving it read-only. |

### D-034 — Suggestion outcomes: edited and expired, each recorded in Gaia

| | |
|---|---|
| Status | Accepted (ah-5414, a request from A Gaia, adapted); amends the agent intents contract (D-027) §1.7 and §2.3, protocol version 1 |
| Decision | A suggestion's outcome is `accepted`, `edited`, `rejected` or `expired`. **`edited`**: the implicit accept. The editor accepts in a transaction of its own and edits in the next, so the server holds a person's accept until that connection's next update, or 1 s (`EDIT_WINDOW_MS`): if that update changes a top-level block the accepted content is in, the outcome is `edited`, else `accepted`. Other connections' updates in between are not counted. **`expired`**: an id the session's own transactions remove (`stream.cancel`, a stream's lease ending, `stop`, the session ending, `stream.end` with no content); `by` is null. A person's reject or Stop stays `rejected`, a restore stays `rejected` by the requester. **Recording**: each outcome goes to the agent session (`suggestion`) and to Gaia, `POST /api/v1/docassistdecision {docassistId, docId, projectId, suggestionId, outcome}`, with the deciding person's token (Gaia Docs D-003); for `expired` and a restore, with a writer's token (connected first). The server now takes `decision.reason` (§2.3): from the connection that rejected, within 60 s, once; it sends the second `suggestion` frame and `PATCH`es the reason onto the recorded row with that person's token. A duplicate (Gaia 422) is ignored; any other failure is logged with ids and status only and not retried. |
| Rationale | Gaia measures how useful suggestions are per run, which needs every outcome, including the ones no person decided. Telling `edited` from the update stream keeps the editor's contract unchanged (no new message from Prometheus); the cost is that an `accepted` reaches the agent up to a second later. A new editor message marking the implicit accept was turned down: it adds a client change and a second source of truth for a decision the server already reads from the doc. |
| Implications | Agents must accept the two new `state` values (Ares: follow-up in A Ares). An explicit accept followed within the window by the same person typing in that block reads as `edited`. Recording is best effort: a Gaia outage loses that outcome. Modules: `decision-watcher.js` (detection), `implicit-accept.js`, `decision-reporter.js`, `decision-recorder.js` (Gaia), `recent-rejections.js`, `handlers/decision-reason.js`. |

### D-035 — Watches: activity pings for docs in a proactive AI mode

| | |
|---|---|
| Status | Accepted (ah-5438, a request from A Ares, adapted); extends the agent intents contract (D-027) with §1.11, protocol version 1 |
| Decision | The first frame on `/intents` may be `{type: watch, protocolVersion: 1, token}` instead of `hello`. A watch carries no doc and writes nothing: every frame it sends is answered `error` `forbidden` (within the agent message rate). **Token**: a service token has no user, so the server checks it with `GET /api/v1/doc?limit=1` instead of `user/me`; Gaia's refusal is `unauthenticated` (`4401`). **Docs**: the server reads each loaded doc with the watch's token (`GET /api/v1/doc/<id>`) when the doc loads, when the watch opens, on every access re-check (D-023) and every 5 minutes while a watch is open (for the changes Gaia does not report); a read started later wins over one that finishes later; a refused read means the watch hears nothing of that doc. **Activity**: while some watch reads a doc's `aiMode` as `mine` or `everywhere`, a monitor on that doc compares the accepted view (blocks, hashes, positions) at most once per `COLLAB_ACTIVITY_INTERVAL_MS` (2 s) and, when it changed and people's updates were in the batch, sends those watches `{type: activity, docId, projectId, aiMode, by, at}`. Updates of agents and restores move the baseline but are never reported. **Limit**: `COLLAB_WATCH_SESSIONS` (4) watches on the server, `too_many_sessions` (`4429`) beyond. |
| Rationale | Clio's proactive mode must learn of edits without logging a Docassist run just to look, and without polling Gaia. Reading the doc with the watch's own token keeps Gaia the authority: the `ares` kind reads only docs of projects with AI on (Gaia Docs D-013), and the mode comes from the same read. One monitor per doc, shared by the watches, keeps the cost of the view to one build per interval per active doc. Adapted from the request: the token check uses a doc list (a service token has no `user/me`); the limit is per server, because the server cannot tell which service client a token belongs to; the request's "ping as in §1.9" has nothing to reuse (the intent API has no keepalive), so a watch relies on the WebSocket close like a session. |
| Implications | Gaia does not notify the server when `aiMode` changes; until it sends `POST /internal/docs/<id>/access` with reason `access` on that change (follow-up in A Gaia), a mode change (or a revoked token) on a loaded doc is seen at its next load, re-check or 5-minute refresh. This per-watch copy of Gaia's answer (`projectId`, `aiMode`, readable or not, at most 5 minutes old) is an explicit departure from the rule that only `session-cache.js` keeps access decisions: it gates only content-free `activity` pings, never a read or a write. Any token Gaia lets list docs may watch, a person's too (it hears only of docs it may read); the server-wide limit lets such watches crowd out Clio: requiring a token without a user needs a Gaia way to tell one (follow-up). The watch learns only of loaded docs (a person is connected); `activity` carries no content (the read-only feed is ah-5439). A person's suggestion that leaves the accepted view is not activity. Modules: `watch-opener.js`, `watch-session.js`, `watch-hub.js`, `activity-monitor.js`, `watch-access.js`; `IntentSession` hands a `watch` first frame over (`onWatch`). |

### D-036 — Observe sessions: the change feed without a Docassist request

| | |
|---|---|
| Status | Accepted (ah-5439, a request from A Ares, adapted); extends the agent intents contract (D-027) with §1.12, protocol version 1 |
| Decision | A `hello` may carry `observe: true` and no `requestId`. The server runs §1.2 steps 1 and 2 with the agent's token and requires the doc's `aiMode` (from the same read, `asked` when none) to be `mine` or `everywhere` (`ai_mode`, `4403`, `details.aiMode`), then the versions, and needs the doc loaded (`no_writer` otherwise). `ready` carries `observe: true`, `actedFor: null`, `checkpointVersionId: null`; no checkpoint is taken. The session gets `snapshot` and `changes` only: no decision watcher, no leases or streams; every message but `stop` is refused `read_only`. **Limit**: one observe session per agent user per doc, apart from `COLLAB_AGENT_SESSIONS_PER_DOC`. **Ends** like a regular session (access lost, locked, deleted, unloaded) and with `stopped` `ai_mode` when a re-check reads another mode; observe sessions are re-checked on every access re-check and every 5 minutes. |
| Rationale | Clio's proactive mode runs cheap checks on a doc's changes after an `activity` ping (D-035) before deciding a run is worth it; logging a `Docassist` row just to look would fill the request log with runs that never happened. Reading the doc with the agent's own token keeps Gaia the authority, and the mode check keeps observation to docs whose owner chose a proactive mode. The feed is the same as a session's, so Clio reads one format. Adapted from the request: `stop` stays allowed (an observer ends cleanly); unknown types stay `bad_message`; the doc must be loaded (the server never loads a doc for an agent), reusing `no_writer`, whose meaning here is "no person has the doc open"; the mode refusal is its own code `ai_mode`, so Clio can tell it from a lost access. |
| Implications | Until Gaia sends `POST /internal/docs/<id>/access` when `aiMode` changes (the D-035 follow-up in A Gaia), a mode change ends an observe session at the next re-check or within 5 minutes. A token Gaia lets read the doc may observe it, a person's too: it reads only what that token may read, and writes nothing. Modules: `hello-check.js` (`createObserveCheck`), `session-opener.js` (`openObserver`), `session-registry.js` (`reserveObserver`), `handlers/read-only.js`; `IntentSession` starts only the change feed for an observe record; `IntentEndpoint` re-checks observers every 5 minutes. |

### D-037 — Block authors in the change feed

| | |
|---|---|
| Status | Accepted (ah-5440, a request from A Ares, adapted); amends the agent intents contract (D-027) §1.7 and §1.8, protocol version 1 |
| Decision | While a doc is loaded, the server records who wrote each block: every Yjs update of a person's connection (a user id in its context) adds that person to the authors of the blocks it touched: each block with an id that holds a changed type, and each block it added to the editor fragment. Updates of agent sessions (`agent:<id>`), restores and the server's own transactions (`notes`, `authors`) add no one. **Storage**: the Y.Map `blockAuthors` in the same Y.Doc, block id → user ids in first-write order, written in its own transaction with origin `authors`; it is saved, loaded and migrated with the doc, with no Gaia schema change. **Feed**: every block of `snapshot` and every block `upsert` of `changes` carries `authors`; a `changes` upsert also carries `by`, the people whose updates in that batch touched the block (`[]` when none). An accept is a person's update, so an accepted suggestion is credited to the person who accepted it. |
| Rationale | Clio's proactive mode acts only in blocks the triggering person wrote and never in blocks of people who opted out (Ares D-002, aa-5415), and waits while someone types in a block; the feed had no author, so Clio failed closed. The server already sees who sends each update, and keeping the record in the doc makes it persist with the content and follow block ids through undo, without a table or a Gaia change. Adapted from the request: "top-level block" became every block with an id on the changed path, so the children of a proposed delete block (listed with `parentId`) get authors too; `by` is first-touch order, like `authors`. |
| Implications | Blocks written before this change, or only by agents, have `authors: []` until a person edits them; agents treat `[]` as unknown. Any formatting change or accept in a block makes the person an author. A restore puts back blocks with their old ids, so their recorded authors apply again; entries of deleted blocks stay in the map (small: ids only). The map is in the shared doc, so a modified client could write it: the editor never does, and refusing person updates that touch `blockAuthors` (and `notes`) is a hardening follow-up. Activity pings (D-035) ignore `authors`. Modules: `block-touches.js` (which blocks a transaction touched), `block-authors.js` (the map and its watch, started on load), `doc-view.js` (`authors`), `change-feed.js` (`by`). |

---

### D-038 — Conversation events accept the project scope or the subscriber's own user scope

| | |
|---|---|
| Status | Accepted (ah-5468, a request from A Prometheus, idea "Threads"; adapted in the drift check); amends D-009, protocol version 1 |
| Decision | `DUAL_SCOPED_EVENTS` (`src/contract/names.js`) carries `conversation.created`, `conversation.comment.created`, `conversation.comment.updated`, `conversation.comment.deleted`, `conversation.vote.added` and `conversation.vote.removed`. For these, an intent is accepted on a project id the socket is a member of (D-008, unchanged) or on `user:<socketUserId>`, the socket's own user scope; another user's scope is refused with `project_not_authorized`, and a socket without a user id has no user scope. That last rule applies to the user-scoped events of D-009 too: before, a socket without a user id matched `user:undefined`; now it is refused. Runtime and service sockets are unchanged: they may not take these events. `/publish` accepts these events on a project id or a `user:` scope, as it already did (it checks only the runtimes and service scopes); runtimes and service scopes stay refused. No event name, envelope field or room format changes. |
| Rationale | Gaia sends the events of direct and group threads to each participant's user scope (`user:<id>`), so members of the project who are not in the thread never receive them; project threads keep the project scope. An event name used to have exactly one scope (project or user, D-009); the conversation events need both, and reusing the user-scope check keeps the access rule in one place. |
| Implications | Prometheus subscribes to the conversation events on its own `user:` scope as well as on the project, and Gaia publishes people-thread events once per participant. Gaia's event registry marks these events `scopes: ['project', 'user']`; `scripts/check-event-registry.js` now reads an event with both scopes as dual-scoped (and only a user scope without project as user-scoped), and reports a registry dual-scoped event missing from `DUAL_SCOPED_EVENTS`. It does not report an event Hermes has as dual-scoped while Gaia still lists only the project scope (accepting the extra scope loses no event), so this change and the Gaia change can merge in either order. Adding an event to the set is an ADR entry plus a test. |

---

### D-039 — Proactive suggestions are decided only by the person they were made for

| | |
|---|---|
| Status | Accepted (ah-5442, a request from A Ares, idea "Design", adapted); amends the agent intents contract (D-027) §1.2, §2.2 and §2.3, protocol version 1 |
| Decision | On `hello` the server reads the Docassist row's `kind` (already fetched in §1.2 step 3). A `proactive` request makes the session **owner-only**: every suggestion mark, proposed block and note it writes carries `ownerOnly: true` (Deltos pinned to `dfb0641`, which adds the attribute); asked requests are unchanged. While a doc is loaded, the server watches every transaction of a person's connection: when it removes the id of an owner-only suggestion and that person is not the suggestion's `actedFor`, the server undoes that whole transaction at once (a Yjs `UndoManager` on the editor fragment that tracks only the transaction in hand) and sends that connection `{"type": "suggestion.refused", "id"}` per id. The removal decides nothing: the decision watcher of an owner-only session ignores updates of anyone but `actedFor`, so no outcome is sent to the agent or recorded in Gaia. The owner decides as before. Restores, and the server's and agents' own transactions, are not refused. |
| Rationale | A proactive suggestion answers one person's edit (Ares D-002): only that person knows whether it fits, and an outcome recorded by someone else would teach Clio from the wrong person. The editor hides the controls, but the Y.Doc is shared, so the server is the one place that can enforce it. An undo is a normal Yjs update, so every replica, the refused person's included, converges on the restored state with no new sync message. Adapted from the request: (1) the whole update is undone, not only the suggestion: the editor commits every accept or reject in a transaction of its own, so this is exact for decisions, and an edit that deletes around a suggestion is undone whole rather than partly; (2) Deltos is pinned to the merge commit `dfb0641` because it has no tag after `v1.0.0`; (3) on notes `ownerOnly` is informational, as notes have no decision the server judges. |
| Implications | A writer who is not `actedFor` and selects across an owner-only suggestion and deletes loses the whole deletion; the editor (Prometheus) should keep its decision controls and edits of owner-only content to `actedFor`. A modified client could still clear `ownerOnly` or change `actedFor` on a mark without removing the id: refusing person updates to suggestion attributes is a hardening follow-up, like `blockAuthors` and `notes` in D-037. The refused person still becomes an author of the touched blocks (D-037 records the update before the undo). The guard reads the doc only on transactions that change the editor fragment and, for a person's, only while the doc holds owner-only suggestions. Modules: `owner-only-guard.js` (started on load), `hello-check.js` (`ownerOnly` from `kind`), `session-registry.js` (the record), `attribution.js` (the attribute), `decision-watcher.js` (`mayDecide`), `client-messages.js` (`suggestion.refused`), `gaia-client.js` (`kind`). |

---

### D-040 — Chat-room events ride only on each participant's user scope, never on a project

| | |
|---|---|
| Status | Accepted (ah-5498, follows Gaia live-updates D-014 / agaia-5469); amends D-009, protocol version 1. D-039 is reserved by the open ah-5442 (hermes#47) |
| Decision | `EVENT_ALLOWLIST` and `USER_SCOPED_EVENTS` (`src/contract/names.js`) carry `chatroom.created`, `chatroom.updated`, `chatroom.comment.created`, `chatroom.comment.updated` and `chatroom.comment.deleted`. They are user-scoped only, not in `DUAL_SCOPED_EVENTS`: an intent is accepted on `user:<socketUserId>` alone; a project id (even one the socket is a member of), another user's scope, the runtimes scope and service scopes are refused with `project_not_authorized`, and a socket without a user id has no user scope (D-038). Runtime and service sockets may not take these events. `/publish` accepts them like the other user-scoped events (it checks only the runtimes and service scopes) and delivers them to the sockets subscribed on that user scope. No envelope field or room format changes. |
| Rationale | Gaia publishes the events of direct and group threads (`Chatroom`) once per live participant to `user:<id>`, never to the project (Gaia D-014), because a chat room is readable by its participants only; a project-scope subscription would let any project member's socket receive them. Separate names keep them apart from the dual-scoped `conversation.*` events of discussion and vote rooms (D-038), which are unchanged. |
| Implications | Gaia's event registry marks these events `scopes: ['user']`, so `scripts/check-event-registry.js` against Gaia dev passes again (it failed on every Hermes PR since agaia-5469 merged). Prometheus subscribes to them on its own `user:` scope only (aprom-5477, People view) and filters by `meta.projectId`. Leaving or deleting a room publishes nothing yet (Gaia D-014). Adding an event to the set is an ADR entry plus a test. |

### D-041 — API clients write doc content through a collab-server HTTP endpoint

| | |
|---|---|
| Status | Accepted (ah-5554, follows Gaia Docs D-017 / agaia-5553); adds an HTTP route to the collab server (D-022), no change to the agent intents contract |
| Decision | The collab server serves `PUT /api/docs/<docId>/content` with the caller's Gaia token as a bearer token and a body `{format: "markdown" \| "html", content, mode: "replace" \| "append"}`. Access is the connect check of a person (D-023: `user/me` with `doc.get`, the doc read) plus `doccontent.update`, and the doc must not be locked. Markdown is rendered by markdown-it (raw HTML escaped; a `mermaid` fence becomes the deltos diagram block); the HTML is read into the deltos schema as a paste is, block ids normalized; content with suggestion marks or proposed blocks, or that does not fit, is refused with 422 and the reason. The server opens the doc with a Hocuspocus direct connection, so a loaded doc is changed live as a minimal diff (as a restore, D-028) and a doc nobody has open is loaded, changed, saved and unloaded. A replace first takes a `checkpoint` version with no `requestId`, with the caller's token. The change is made and saved, rendered, with the caller's token only, inside the doc's save queue; when Gaia does not take it (401, 403, an error) the write's own items are undone (a Y.UndoManager on its origin) before any other save, so it never reaches Gaia with another writer's token. Edits made while the checkpoint is taken get it taken again; a replace on a doc that still changed is refused (`409 conflict`). A replace keeps the ids of the doc's blocks at the same places when the types match. Its Yjs origin carries the caller's user id, so the change feed, block authors and the owner-only guard (D-039) treat it as that person's edit; a write the guard undoes is refused with 409. The body limit is `COLLAB_MAX_WRITE_BYTES` (1 MB). |
| Rationale | Gaia D-017: an API client's write is a normal edit under its own authority, so it goes through the one process that holds the live Yjs state and saves with the writer's own token (Gaia D-003), never around it by writing `Doccontent`. Reusing the person's access check and the restore's diff keeps one access rule and one way of changing a live doc. |
| Implications | gaia-mcp (adt-5555) is the first client. The route lives under `/api/`, beside Gaia's `/internal/`; the router answers 404/405 under both. markdown-it 14.1.0 is a new direct dependency (14, not 15, whose `entities` needs Node 20.19 while the image runs Node 18). On the server `@tiptap/html` parses with zeed-dom, which loses `<pre><code class="language-…">`; the languages are read from the HTML and set in document order (`src/content-write/code-languages.js`). Any answer but 200 leaves the doc as it was, so a retry cannot land twice; only a 200 lost on the way back can make an `append` retry land twice. |

### D-042 — JSON log lines, OTLP metrics and the publish's trace id as correlation id

| | |
|---|---|
| Status | Accepted (ah-5610, Gaia Process Platform — Observability, PP-007 phase 2); no change to the envelope or the events |
| Decision | The relay (`src/start-hermes.js`) logs through `src/telemetry/json-logger.js`: one JSON object per line with `ts`, `level`, `msg`, `service: "hermes"`, `correlation_id` and the caller's fields. Values under keys containing `key`, `password`, `secret`, `token` or `payload` are redacted at any depth (`src/telemetry/redact.js`). `POST /publish` takes the trace id of a valid W3C `traceparent` header, else of `meta.traceparent`, as the `correlation_id` of its log lines (`src/telemetry/trace-context.js`); without one the field is null. With `OTEL_EXPORTER_OTLP_ENDPOINT` set, an OTel MeterProvider (resource `service.name=hermes`, `deployment.environment`) pushes the `src/metrics.js` counters as observable counters (`p4m_hermes_auth_total{result}`, `p4m_hermes_publish_total{result}`, …, `src/telemetry/relay-instruments.js`) and the gauges `p4m_hermes_sockets_connected` and `p4m_hermes_rooms` over OTLP/HTTP; unset, nothing is exported and the OTel packages are not loaded. `GET /health` is unchanged. |
| Rationale | One log format and one metrics path across Gaia, Hermes and Ares let the collector, Loki and Grafana read every service the same way, and a publish's lines can be found by the id Gaia returned. Observable counters read the existing in-memory buckets, so the relay code counts as before and `/health` keeps its numbers. |
| Implications | New dependencies `@opentelemetry/api`, `@opentelemetry/sdk-metrics`, `@opentelemetry/resources` (2.x) and `@opentelemetry/exporter-metrics-otlp-http` (0.223.x): the 3.x / 0.3xx lines need Node 22.15 while the image runs Node 18. No spans are created and no trace is exported (Tempo is out of scope). The collab server keeps its own logger (separate issue). |

### D-043 — Hermes is the platform's clock: a heartbeat to registered subscribers

| | |
|---|---|
| Status | Accepted (ah-5640, Gaia Process Platform PP-004 and PP-005, Hermes doc *Process Platform — Hermes clock heartbeat* sections 2–4, migration step 1); ships linked with Gaia's `clocktick` resource (agaia-5641) |
| Decision | Hermes sends a heartbeat to every subscriber in the registry `src/contract/clock.js`, today only `gaia: { url: '{GAIA_URL}/api/v1/clocktick', intervalSeconds: 1, timeoutMs: 500 }`. At every wall-clock boundary of the subscriber's interval it posts, with its service token (D-019), the JSON:API create `{"data": {"type": "clocktick", "attributes": {"subscriber", "sequence", "at", "intervalSeconds"}}}`: `sequence` numbers the subscriber's boundaries since Hermes started (1, 2, …), `at` is Hermes' time in ISO 8601 with milliseconds, `intervalSeconds` the configured interval. Registration is static. `HERMES_CLOCK_URLS` (`name=url,…`) and `HERMES_CLOCK_INTERVALS` (`name=seconds,…`, 1 to 86400) override a subscriber's URL and interval; an unknown name or a bad value stops Hermes at start. The clock is off with `HERMES_CLOCK=off` or without a service identity. The heartbeat (`src/clock/heartbeat.js`) decides when; the gateway (`src/auth/clock-tick-client.js`) does the HTTP call. |
| Rationale | Gaia's durable runtime must learn that time passed (retry backoff, timers, expired leases) and its workers may not wake themselves. A heartbeat that carries no schedule names keeps D-001: Hermes knows no domain logic and stores nothing; what is due is computed in Gaia from its database clock. The sequence lets a subscriber see a restart (a lower number) and skipped ticks (a gap). |
| Implications | Fire and forget: a tick that fails (no token yet, subscriber down, erroring or slower than `timeoutMs`) is logged as `Hermes clock <name> #<sequence>: failed, …` with the status only and never retried; the next tick carries the news. At most one tick is in flight per subscriber: a boundary that comes while one is pending is skipped and logged as `…: skipped, previous tick still in flight`. Skipped boundaries still take a sequence number. The first tick after a start waits for the next boundary. Every replica ticks; subscribers must accept repeats (Gaia upserts the last tick). The Hermes service client needs the `clocktick.create` scope. The schedule ticker (D-031) was retired by D-044. Clock metrics (`hermes_clock_*`) come with the observability work. Adding a subscriber is a contract change with an ADR entry here. |

### D-044 — Hermes no longer ticks named schedules; the heartbeat is the only clock

| | |
|---|---|
| Status | Accepted (ah-5677, Gaia PP-004, Hermes doc *Process Platform — Hermes clock heartbeat* section 5 step 3); supersedes D-031; ships linked with Gaia's removal of the `scheduletick` resource (agaia-5678) |
| Decision | The schedule ticker is removed: `src/schedules/` (ticker, factory, config), the gateway `src/auth/gaia-schedule-client.js`, the allowlist `src/contract/schedules.js`, `scripts/check-schedule-registry.js` with its CI step, and the settings `HERMES_SCHEDULES` and `HERMES_SCHEDULE_INTERVALS`. Hermes sends no `/scheduletick` requests and knows no schedule names. The clock heartbeat (D-043) and the service-token gateway it uses are unchanged. |
| Rationale | Gaia keeps schedules as data and runs `docs.reconcile` from its own system schedule (agaia-5676), woken by the heartbeat. Hermes' second clock path and its copy of the schedule names are no longer needed, which removes the allowlist drift D-031 had to check in CI. |
| Implications | The heartbeat is safe with several replicas: every replica ticks and Gaia records one tick per aligned slot. The `scheduletick.create` scope is no longer used; an existing client may drop it. Setting `HERMES_SCHEDULES` or `HERMES_SCHEDULE_INTERVALS` has no effect. Hermes must be deployed with or after the Gaia change that moves `docs.reconcile` into its own schedules (agaia-5676, done), and before Gaia drops the `scheduletick` resource. |

### D-045 — `workflow.run.started` is a project-scoped event

| | |
|---|---|
| Status | Accepted (ah-5867, Prometheus idea *Integration Observability*, Hermes doc *Process Platform — Hermes run, job and completion events* section 2); ships linked with the Gaia change that publishes it |
| Decision | `EVENT_ALLOWLIST` carries `workflow.run.started` (`src/contract/names.js`). Like `workflow.run.finished` (D-026) it is a plain project event: `projectId` is the run's project id, so `/publish` and socket intents apply the member check of D-008, with no user, runtime or service scope. The payload is ids only; its fields are defined by Gaia. |
| Rationale | Prometheus shows that an automation is running on a record, and needs the start as well as the finish. Project members already subscribe through the member check of D-008, so the event needs no new scope or policy. The drift check against Gaia's event registry keeps both lists in step. |
| Implications | Project members may subscribe; non-members get `project_not_authorized`. Gaia's `EventNames.php` and `events.json` must carry the name in the linked change. Other events in the doc are out of scope. |

### D-046 — `agent.retry.requested` is a user-scoped and runtimes-scoped event

| | |
|---|---|
| Status | Accepted (ah-5884, Gaia agent runtime requirement AR-004); ships linked with the Gaia change that publishes it (Gaia registers the name in `app/metadata/events.php`) |
| Decision | `EVENT_ALLOWLIST`, `USER_SCOPED_EVENTS` and `RUNTIME_SCOPED_EVENTS` carry `agent.retry.requested` (`src/contract/names.js`), with the same scopes as `workflow.agent.run.requested` (D-017, D-020): `projectId` is `user:<agentUserId>` or `runtimes`. The envelope is unchanged; `meta` carries the ids `blockId`, `issueId`, `agentId` and `attempt`; Hermes only checks that `meta` is an object, Gaia owns those shapes. |
| Rationale | After a timed retry Gaia asks the runtime that serves the agent to re-run the issue. It is the same kind of request as an agent run, so it takes the same scopes and policy, with no new rule. |
| Implications | Only the agent's own socket or a runtime service socket may subscribe; users, other agents and project scopes get `project_not_authorized`. Gaia's `EventNames.php` and `events.json` must carry the name in the linked change. |

---

## Open questions

- Replace `projectId: "user:…"` with a real `scope` field (requires Gaia + Prometheus).
- Sharing the allowlist as a package instead of lockstep PHP / JS copies.
