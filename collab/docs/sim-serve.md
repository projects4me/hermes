# Collab simulation harness: serve mode

Runs the real collab server on `127.0.0.1` (a free port) against a stub Gaia, with scripted people on the real
clock, so an agent in another process (Clio, in Python) can test the intent API (`agent-intents-contract.md`) with
people typing while it works. The in-process harness (`tests/support/sim`) runs on a fake clock in Node and cannot
be reached from another process.

```
npm run sim:serve -- --scenario scripts/sim-serve/example.json
```

It refuses to start with `NODE_ENV=production`. Keep stdin open (a pipe): closing it stops the run.

## Output (stdout, one JSON object per line)

1. When ready: `{"port": 53211, "docId": "doc-sim", "requestId": "req-sim", "token": "<agent token>"}`. The agent
   connects to `ws://127.0.0.1:<port>/intents` and sends `hello` with those values (protocol 1, schema 1). The
   agent user is `agent-sim`; the Docassist request names the first writer of the scenario as `requestedBy`.
   The `hello` is refused with `no_writer` until a writer has connected: retry until the scenario's `connect` step ran.
2. At the end (last step and `endAtMs` passed, or stdin closed): the final doc as the agent's view builds it,
   `{"blocks": [...], "suggestions": [...], "notes": [...]}`. Suggestions carry `source`, `authorId` and
   `requestId`. Then the process exits with 0 (1 if a step failed; the reason is on stderr).

## Scenario file

```json
{
  "speed": 1,
  "endAtMs": 8000,
  "people": [{"name": "ana"}, {"name": "bo", "canWrite": false}],
  "steps": [
    {"at": 0, "person": "ana", "do": "connect"},
    {"at": 300, "person": "ana", "do": "type", "text": "hello world", "offset": 0},
    {"at": 4000, "person": "ana", "do": "accept", "suggestion": 0}
  ]
}
```

`at` is milliseconds from the start, divided by `speed`; `endAtMs` keeps the run open at least that long.
A person's name is also their Gaia token. A step of a person who is not connected is skipped.

| `do` | Fields | |
|---|---|---|
| `connect` | | Opens the doc and waits for the sync |
| `leave` | | Closes the connection |
| `type` | `text`, `offset` (end by default) | Types; `\n` starts a paragraph. New blocks get a block id, as the editor does |
| `delete` | `from`, `to` | Deletes a range of the text |
| `accept`, `reject` | `suggestion`: id or position among pending (0) | Decides a suggestion; the agent gets a `suggestion` frame |
| `resolveNote` | `note`: id or position (0) | Marks the note `resolved` |
| `deleteBlock` | `block`: id or position (0) | Deletes a top-level block |
| `lock`, `unlock` | no person | Locks the doc and makes Gaia's access call |
| `closeRequest` | no person | Finishes the Docassist request and makes the access call (the session ends `request_closed`) |
