# Collab simulation harness

Scripted people edit one doc through the real collab server (`createCollabServer`). It runs on a fake clock, over
an in-process network with seeded jitter, against the stub Gaia (`../stub-gaia.js`). Nothing listens on a socket,
and simulated minutes take milliseconds. `tests/collab-sim.test.js` uses it.

```js
const { createSim } = require('./support/sim');

test('two people converge and Gaia gets the content', async (t) => {
	const sim = createSim(t, { seed: 42 });
	const ana = await sim.person('ana').connect();
	const bo = await sim.person('bo').connect();

	ana.type('hello');
	bo.type(' world', { at: 0 });
	const content = await sim.expectConverged(); // settles first: the 30 s render idle runs too
	assert.equal(sim.gaia.savedContent(sim.docId), content);
});
```

## The simulation: `createSim(t, options)`

| Option | Default | |
|---|---|---|
| `seed` | `SIM_SEED`, else random | Seeds the network jitter, Gaia latency and anything the script draws from `sim.random`. |
| `docId` | `doc-1` | The doc everyone opens (`doc:<docId>`); it is added to the stub Gaia. |
| `latencyMs` | `[5, 80]` | Delay of one WebSocket frame. |
| `gaiaLatencyMs` | `[5, 40]` | Delay of one Gaia answer. |
| `timings` | production (`DEFAULT_TIMINGS`) | Server timings. Simulated time is cheap, so tests keep the real ones. |
| `maxSettleMs` | 10 minutes | Simulated time `settle()` and `connect()` may take before they fail. |

| Member | |
|---|---|
| `sim.person(name, {canWrite = true})` | Adds a person. Their Gaia token is `name`, with writer or reader permissions. |
| `sim.advance(ms)` | Moves the clock forward, firing each due timer in order and letting its async work finish. |
| `sim.settle({maxMs})` | Runs the clock until no frame, Gaia answer or timeout is pending. Intervals (pings) do not count. Throws after `maxMs`. |
| `sim.expectConverged()` | Settles, then checks that every live person and the server hold the same doc. Returns the content. |
| `sim.gaia` | The stub Gaia (below). |
| `sim.notifyAccess(docId, reason)` | Gaia's internal access call to the server, in process. Returns the HTTP status. |
| `sim.random` | The seeded source: `next()`, `int(min, max)`, `pick(items)`, `chance(p)`. Draw script randomness from it, so a seed replays the whole run. |
| `sim.errors` | What the server logged as errors. |
| `sim.server`, `sim.clock`, `sim.docId` | For checks the API does not cover. |
| `sim.failure(message)` | An Error whose message names the seed. Use it as the message of your own asserts. |

## People

| Method | |
|---|---|
| `await person.connect({wait = true})` | Opens the doc and runs the clock until the provider is synced or the server closed it. |
| `person.type(text, {at, force})` | Types at an offset of the doc's text, at the end by default. `\n` starts a new paragraph. |
| `person.delete(from, to, {force})` | Deletes a range; across paragraphs it joins them. |
| `person.offline({drop = false})` | The network goes away. Frames are held and arrive once back online. With `drop` they are lost, and the connection breaks once back online. |
| `person.online()` | The network is back. |
| `person.disconnect()` | Closes the editor. Later edits stay local until the next `connect()`. |
| `person.content()` | The doc's text as they see it: paragraphs joined by `\n`. |
| `person.messages()` | The stateless messages received, parsed (`schema`, `access`, `deleted`, `unsaved`, `saved`). |
| `person.closes()` | Close events of their connections: `{code, reason}`. |
| `person.send(json)` | Sends a stateless message. |
| `person.isLive()` | Connected, online and synced, so they count for `expectConverged()`. |

A read-only person's editor refuses `type` and `delete` (they return `false`), as Prometheus does. A person turns
read-only when the server's `access` message says so. `{force: true}` sends the edit anyway, to show that the server
ignores it.

Offsets count each paragraph's text plus one for each paragraph break. Edits go through the person's Y.Doc editor
fragment (`default`: paragraphs holding text), with no browser and no ProseMirror view.

## Gaia: `sim.gaia`

| Member | |
|---|---|
| `lock(docId)` / `unlock(docId)` | Changes the doc and makes the internal access call (`locked` / `unlocked`). |
| `delete(docId)` | Deletes the doc and makes the access call (`deleted`). |
| `saved(docId)` | The Doccontent attributes Gaia holds (`state`, `html`, `plainText`, …), or null. |
| `savedContent(docId)` | The saved Yjs state's text, in the same form as `person.content()`. |
| `versions(docId)` | The doc's Docversions in creation order: `{id, kind, name, restoredFromId, content}`, `content` being the snapshot's text. |
| `writes()` | The Doccontent POST and PATCH requests, in order. |
| `outage(status)` | Gaia answers every call with this status; `null` ends it. |
| `addUser`, `addDoc`, `stub` | The underlying stub, for anything else. |

## How it works

- **Clock** (`clock.js`): replaces the global `setTimeout`, `setInterval` and `Date`. It fires one timer at a time in
  due order, and between timers it drains promises and ticks with the real `setImmediate`. It does not use
  `node:test` `mock.timers`, because the collab tests run on Node 18 (CI, test container), whose mock timers cannot
  mock `Date` and lose timers set from a timer callback.
- **Network** (`network.js`): each connection is a link with a `ws`-like end, handed to Hocuspocus with
  `handleConnection`, and a browser-like end, built by the provider through `WebSocketPolyfill`. Each frame gets a
  seeded delay, but frames in one direction keep their order, as on a WebSocket. Server pings get pongs, so a link
  held offline for two ping intervals is closed by the server (4408), as in production.
- **Gaia** (`gaia.js`): the server's `fetch` calls to `http://gaia.sim` go to the stub's `respond()` in process,
  after a seeded delay. Other URLs use the real `fetch`.
- **Determinism**: the seed drives every delay, the Yjs client ids are fixed per person, and the provider's
  reconnect back-off runs without jitter. A seed replays the same run, and a failing run names its seed:
  `SIM_SEED=<seed> node --test tests/collab-sim.test.js`. `SIM_DEBUG=1` adds where each pending timer was set to a
  "timed out" error.

## Other actor kinds

`sim.addActor(actor)` takes any actor with `name`, `ydoc`, `isLive()` and `stop()`. `Person` is the one kind
today; an agent actor would implement the same four and register itself the same way.
