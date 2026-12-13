const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const WebSocket = require('ws');

// The browser provider expects a global Web Crypto, which Node 18 does not have.
globalThis.crypto ??= require('node:crypto').webcrypto;

const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');
const { createCollabServer } = require('../src/collab-server');
const { startStubGaia, WRITER, READER } = require('./support/stub-gaia');

const DOC = 'doc:doc-1';
const SECRET = 'test-secret';
const OPTIONS = { timeout: 10000 };
const FAST = { debounceMs: 50, maxDebounceMs: 200, renderIdleMs: 300, connectionTimeoutMs: 1000, finalSaveRetryMs: [100, 100] };

function silentLogger() {
	const errors = [];
	return { errors, error: (message) => errors.push(message), info() {} };
}

/**
 * Registers cleanups that run last-in first-out after the test: providers
 * leave before the server stops, and the server stops before Gaia does, so
 * the final saves reach Gaia.
 */
function cleanups(t) {
	if (!t.cleanups) {
		t.cleanups = [];
		t.after(async () => {
			for (const cleanup of t.cleanups.reverse()) {
				await cleanup();
			}
		});
	}
	return t.cleanups;
}

async function startServer(t, gaia, timings = FAST, logger = silentLogger(), options = {}) {
	const server = createCollabServer({ gaiaUrl: gaia.url, port: 0, secret: SECRET, timings, logger, ...options });
	await server.listen(0);
	cleanups(t).push(() => server.destroy());
	return server;
}

async function setup(t, timings, logger, options) {
	const gaia = await startStubGaia();
	cleanups(t).push(() => gaia.close());
	gaia.addDoc('doc-1', { projectId: 'project-1' });
	gaia.addDoc('doc-locked', { projectId: 'project-1', locked: true });
	gaia.addUser('writer-a', { id: 'user-a', permissions: WRITER });
	gaia.addUser('writer-b', { id: 'user-b', permissions: WRITER });
	gaia.addUser('reader', { id: 'user-r', permissions: READER });
	const server = await startServer(t, gaia, timings, logger, options);
	return { gaia, server };
}

/**
 * Connects a provider and resolves once it is synced (or at once with
 * `waitForSync: false`), or rejects when the server refuses it. The provider
 * collects the server's schema messages in `schemas`, its other stateless
 * messages in `messages` and its close events in `closes`.
 */
function connect(t, server, token, name = DOC, { waitForSync = true } = {}) {
	const messages = [];
	const schemas = [];
	const closes = [];
	return new Promise((resolve, reject) => {
		const socket = new HocuspocusProviderWebsocket({
			url: `ws://127.0.0.1:${server.address.port}`,
			WebSocketPolyfill: WebSocket,
			quiet: true,
			// Runs before the provider's own close handling, which reconnects on 4409: stop it, as Prometheus does.
			onClose: ({ event }) => {
				if (event.code === 4409) {
					socket.disconnect();
				}
			}
		});
		const provider = new HocuspocusProvider({
			websocketProvider: socket,
			name,
			token,
			document: new Y.Doc(),
			quiet: true,
			onStateless: ({ payload }) => {
				const message = JSON.parse(payload);
				(message.type === 'schema' ? schemas : messages).push(message);
			},
			onClose: ({ event }) => closes.push({ code: event.code, reason: event.reason }),
			onSynced: () => resolve(provider),
			onAuthenticationFailed: ({ reason }) => {
				close();
				reject(new Error(`authentication failed: ${reason}`));
			}
		});
		function close() {
			provider.destroy();
			socket.destroy();
		}
		provider.close = close;
		provider.messages = messages;
		provider.schemas = schemas;
		provider.closes = closes;
		cleanups(t).push(close);
		if (!waitForSync) {
			resolve(provider);
		}
	});
}

function write(provider, text) {
	const fragment = provider.document.getXmlFragment('default');
	const paragraph = new Y.XmlElement('paragraph');
	const xmlText = new Y.XmlText();
	xmlText.insert(0, text);
	paragraph.insert(0, [xmlText]);
	fragment.insert(fragment.length, [paragraph]);
}

function text(provider) {
	return provider.document.getXmlFragment('default').toString();
}

async function waitFor(check, timeoutMs = 3000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) {
			throw new Error('timed out');
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function notifyAccess(server, docId, reason, secret = SECRET) {
	return fetch(`http://127.0.0.1:${server.address.port}/internal/docs/${docId}/access`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(secret === null ? {} : { 'X-Collab-Secret': secret }) },
		body: JSON.stringify({ reason })
	});
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function contentRow(gaia) {
	return [...gaia.contents.values()][0]?.attributes;
}

test('two writers on doc:<id> converge', OPTIONS, async (t) => {
	const { server } = await setup(t);
	const a = await connect(t, server, 'writer-a');
	const b = await connect(t, server, 'writer-b');

	write(a, 'from a');
	write(b, 'from b');

	await waitFor(() => text(a).includes('from b') && text(b).includes('from a'));
	assert.equal(text(a), text(b));
});

test('unknown tokens, users denied doc.get and unreadable docs cannot connect', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	gaia.addUser('no-get', { id: 'user-x', permissions: { 'doc.get': 0, 'doc.update': 1 } });

	await assert.rejects(connect(t, server, 'unknown'), /authentication failed/);
	await assert.rejects(connect(t, server, 'no-get'), /authentication failed/);
	await assert.rejects(connect(t, server, 'writer-a', 'doc:missing'), /authentication failed/);
	await assert.rejects(connect(t, server, 'writer-a', 'project:1'), /authentication failed/);
});

test('a user with no doc permission rows connects and edits, as the permissive default allows', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	gaia.addUser('no-rows', { id: 'user-n', permissions: {} });
	const plain = await connect(t, server, 'no-rows');
	const writer = await connect(t, server, 'writer-a');

	write(plain, 'from no rows');

	await waitFor(() => text(writer).includes('from no rows'));
	await waitFor(() => contentRow(gaia)?.state);
});

test('the access re-check follows the rows: none keeps editing, doc.update 0 turns read-only, doc.get 0 closes', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	gaia.addUser('no-rows', { id: 'user-n', permissions: {} });
	gaia.addUser('no-rows-2', { id: 'user-m', permissions: {} });
	gaia.addUser('no-rows-3', { id: 'user-o', permissions: {} });
	const kept = await connect(t, server, 'no-rows');
	const demoted = await connect(t, server, 'no-rows-2');
	const removed = await connect(t, server, 'no-rows-3');
	gaia.addUser('no-rows-2', { id: 'user-m', permissions: { 'doc.update': 0 } });
	gaia.addUser('no-rows-3', { id: 'user-o', permissions: { 'doc.get': 0 } });

	assert.equal((await notifyAccess(server, 'doc-1', 'access')).status, 202);
	await waitFor(() => demoted.messages.length > 0 && removed.closes.length > 0, 1000);

	assert.deepEqual(demoted.messages, [{ type: 'access', readOnly: true, reason: 'access' }]);
	assert.deepEqual(removed.closes[0], { code: 4401, reason: 'access lost' });
	await sleep(100);
	assert.deepEqual(kept.messages, []);
	assert.deepEqual(kept.closes, []);
	write(demoted, 'from demoted');
	write(kept, 'from kept');
	await waitFor(() => text(demoted).includes('from kept'));
	assert.doesNotMatch(text(kept), /from demoted/);
});

test('a reader sees changes but cannot change the document', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const writer = await connect(t, server, 'writer-a');
	const reader = await connect(t, server, 'reader');

	write(writer, 'from writer');
	await waitFor(() => text(reader).includes('from writer'));
	write(reader, 'from reader');
	await new Promise((resolve) => setTimeout(resolve, 200));

	assert.doesNotMatch(text(writer), /from reader/);
	await waitFor(() => contentRow(gaia)?.state);
	assert.ok(gaia.writes().every((request) => request.headers.authorization === 'Bearer writer-a'));
});

test('a locked doc is read-only for a writer', OPTIONS, async (t) => {
	const { server } = await setup(t);
	const first = await connect(t, server, 'writer-a', 'doc:doc-locked');
	const second = await connect(t, server, 'writer-b', 'doc:doc-locked');

	write(first, 'blocked');
	await new Promise((resolve) => setTimeout(resolve, 200));

	assert.doesNotMatch(text(second), /blocked/);
});

test('the content is saved, rendered when idle and reloaded after a restart', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const writer = await connect(t, server, 'writer-a');

	write(writer, 'kept');
	await waitFor(() => contentRow(gaia)?.state);
	assert.equal(contentRow(gaia).html, null);
	await waitFor(() => contentRow(gaia).html === '<p>kept</p>');
	assert.equal(contentRow(gaia).plainText, 'kept');

	writer.close();
	await server.destroy();
	const restarted = await startServer(t, gaia);
	const reader = await connect(t, restarted, 'reader');

	assert.match(text(reader), /kept/);
});

test('the last disconnect writes html and plainText and unloads the doc', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000 });
	const writer = await connect(t, server, 'writer-a');

	write(writer, 'final words');
	await waitFor(() => contentRow(gaia)?.state);
	assert.equal(contentRow(gaia).html, null);
	writer.close();

	await waitFor(() => contentRow(gaia).plainText === 'final words');
	assert.equal(contentRow(gaia).html, '<p>final words</p>');
	await waitFor(() => server.getDocumentsCount() === 0);
});

function writeDiagram(provider, source, blockId) {
	const fragment = provider.document.getXmlFragment('default');
	const diagram = new Y.XmlElement('diagram');
	diagram.setAttribute('blockId', blockId);
	diagram.setAttribute('language', 'mermaid');
	const xmlText = new Y.XmlText();
	xmlText.insert(0, source);
	diagram.insert(0, [xmlText]);
	fragment.insert(fragment.length, [diagram]);
}

test('a diagram block saves, renders html and plainText and is versioned like any block', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000 });
	const writer = await connect(t, server, 'writer-a');
	const source = 'graph TD; A-->B';

	writeDiagram(writer, source, 'dddddddddddd');
	await waitFor(() => contentRow(gaia)?.state);
	await nameVersion(writer, 'With diagram');
	writer.close();

	await waitFor(() => contentRow(gaia).plainText?.includes(source));
	assert.match(contentRow(gaia).html, /<pre[^>]*data-type="diagram"[^>]*data-language="mermaid"|<pre[^>]*data-language="mermaid"[^>]*data-type="diagram"/);
	assert.match(contentRow(gaia).html, /dddddddddddd/);
	const [version] = versionRows(gaia);
	assert.equal(version.schemaVersion, 2);
	const stored = gaia.versionStates.get(version.stateId).attributes;
	const ydoc = new Y.Doc();
	Y.applyUpdate(ydoc, Buffer.from(stored.state, 'base64'));
	assert.match(ydoc.getXmlFragment('default').toString(), /<diagram/);
	await waitFor(() => server.getDocumentsCount() === 0);
});

test('a Gaia failure keeps the server up and the final save retries until Gaia takes it', OPTIONS, async (t) => {
	const logger = silentLogger();
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, finalSaveRetryMs: [300, 300] }, logger);
	const writer = await connect(t, server, 'writer-a');
	gaia.refuseWrites('writer-a', 500);

	write(writer, 'survives');
	await waitFor(() => logger.errors.some((message) => /not saved \(gaia doccontent create answered 500\)/.test(message)));
	writer.close();
	await new Promise((resolve) => setTimeout(resolve, 100));
	gaia.allowWrites('writer-a');

	await waitFor(() => contentRow(gaia)?.plainText === 'survives');
	await waitFor(() => server.getDocumentsCount() === 0);
	const reader = await connect(t, server, 'reader');
	assert.match(text(reader), /survives/);
});

test('the access endpoint rejects a missing or wrong secret and changes nothing', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const writer = await connect(t, server, 'writer-a');
	gaia.addDoc('doc-1', { locked: true });

	assert.equal((await notifyAccess(server, 'doc-1', 'locked', null)).status, 401);
	assert.equal((await notifyAccess(server, 'doc-1', 'locked', 'wrong')).status, 401);
	assert.equal((await notifyAccess(server, 'doc-1', 'other')).status, 400);
	const get = await fetch(`http://127.0.0.1:${server.address.port}/internal/docs/doc-1/access`);
	assert.equal(get.status, 405);
	await sleep(200);

	assert.deepEqual(writer.messages, []);
	assert.ok(gaia.requests.filter((request) => request.path === '/api/v1/doc/doc-1').length === 1);
});

test('the lock state follows Gaia on load and after locked and unlocked notices', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	await connect(t, server, 'writer-a');
	await connect(t, server, 'reader', 'doc:doc-locked');
	assert.equal(server.contentStore.isLocked(DOC), false);
	assert.equal(server.contentStore.isLocked('doc:doc-locked'), true);

	gaia.addDoc('doc-1', { projectId: 'project-1', locked: true });
	assert.equal((await notifyAccess(server, 'doc-1', 'locked')).status, 202);
	await waitFor(() => server.contentStore.isLocked(DOC), 1000);

	gaia.addDoc('doc-1', { projectId: 'project-1', locked: false });
	assert.equal((await notifyAccess(server, 'doc-1', 'unlocked')).status, 202);
	await waitFor(() => !server.contentStore.isLocked(DOC), 1000);
});

test('a lock makes open editors read-only within a second and tells them; an unlock restores editing', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const a = await connect(t, server, 'writer-a');
	const b = await connect(t, server, 'writer-b');
	const reader = await connect(t, server, 'reader');
	gaia.addDoc('doc-1', { locked: true });

	assert.equal((await notifyAccess(server, 'doc-1', 'locked')).status, 202);
	await waitFor(() => a.messages.length > 0 && b.messages.length > 0, 1000);
	assert.deepEqual(a.messages, [{ type: 'access', readOnly: true, reason: 'locked' }]);
	assert.deepEqual(b.messages, [{ type: 'access', readOnly: true, reason: 'locked' }]);
	write(a, 'after lock');
	await sleep(200);
	assert.doesNotMatch(text(b), /after lock/);
	assert.deepEqual(reader.messages, []);

	gaia.addDoc('doc-1', { locked: false });
	assert.equal((await notifyAccess(server, 'doc-1', 'unlocked')).status, 202);
	await waitFor(() => b.messages.length === 2);
	assert.deepEqual(b.messages[1], { type: 'access', readOnly: false, reason: 'unlocked' });
	write(b, 'after unlock');
	await waitFor(() => text(reader).includes('after unlock'));
	await waitFor(() => contentRow(gaia)?.state);
	assert.ok(gaia.writes().every((request) => request.headers.authorization !== 'Bearer reader'));
});

test('a deleted doc closes its connections and tells them', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const writer = await connect(t, server, 'writer-a');
	const reader = await connect(t, server, 'reader');
	gaia.deleteDoc('doc-1');

	assert.equal((await notifyAccess(server, 'doc-1', 'deleted')).status, 202);
	await waitFor(() => writer.closes.length > 0 && reader.closes.length > 0, 1000);

	for (const provider of [writer, reader]) {
		assert.deepEqual(provider.messages, [{ type: 'deleted' }]);
		assert.deepEqual(provider.closes[0], { code: 4401, reason: 'doc deleted' });
	}
});

test('a user who lost access is closed, others stay', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const writer = await connect(t, server, 'writer-a');
	const reader = await connect(t, server, 'reader');
	gaia.addUser('reader', { id: 'user-r', permissions: READER, docIds: [] });

	assert.equal((await notifyAccess(server, 'doc-1', 'access')).status, 202);
	await waitFor(() => reader.closes.length > 0, 1000);

	assert.deepEqual(reader.closes[0], { code: 4401, reason: 'access lost' });
	assert.deepEqual(reader.messages, []);
	await sleep(100);
	assert.deepEqual(writer.closes, []);
	assert.deepEqual(writer.messages, []);
});

test('saves failing past the threshold tell clients the doc is unsaved, then saved once Gaia takes it', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, saveRetryMs: [50], unsavedAfterMs: 300 });
	const writer = await connect(t, server, 'writer-a');
	gaia.refuseWrites('writer-a', 500);

	write(writer, 'pending');
	await waitFor(() => writer.messages.some((message) => message.type === 'unsaved'));
	const unsaved = writer.messages.find((message) => message.type === 'unsaved');
	assert.match(unsaved.since, /^\d{4}-\d{2}-\d{2}T/);
	const late = await connect(t, server, 'reader');
	await waitFor(() => late.messages.length > 0);
	assert.deepEqual(late.messages[0], unsaved);

	gaia.allowWrites('writer-a');
	await waitFor(() => writer.messages.some((message) => message.type === 'saved'));
	assert.match(contentRow(gaia).state, /\S/);
	assert.deepEqual(writer.messages.filter((message) => message.type === 'unsaved'), [unsaved]);
});

test('a save that recovers before the threshold sends no message', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, saveRetryMs: [50], unsavedAfterMs: 2000 });
	const writer = await connect(t, server, 'writer-a');
	gaia.refuseWrites('writer-a', 500);

	write(writer, 'brief outage');
	await waitFor(() => gaia.writes().length >= 2);
	gaia.allowWrites('writer-a');
	await waitFor(() => contentRow(gaia)?.state);
	await sleep(100);

	assert.deepEqual(writer.messages, []);
});

test('an oversized update closes the connection and is not applied', OPTIONS, async (t) => {
	const { server } = await setup(t, FAST, silentLogger(), { limits: { maxUpdateBytes: 2000 } });
	const sender = await connect(t, server, 'writer-a');
	const other = await connect(t, server, 'writer-b');

	write(sender, 'x'.repeat(5000));
	await waitFor(() => sender.closes.length > 0);

	assert.deepEqual(sender.closes[0], { code: 1009, reason: 'update too large' });
	await sleep(100);
	assert.doesNotMatch(text(other), /xxxx/);
});

test('a connection over the update rate is closed', OPTIONS, async (t) => {
	const { server } = await setup(t, FAST, silentLogger(), { limits: { maxUpdatesPerSecond: 5 } });
	const sender = await connect(t, server, 'writer-a');

	for (let index = 0; index < 20; index += 1) {
		write(sender, `burst ${index}`);
	}
	await waitFor(() => sender.closes.length > 0);

	assert.deepEqual(sender.closes[0], { code: 4429, reason: 'too many updates' });
	// The provider reconnects after 4429; ws cannot close a socket still opening, so let it finish.
	await waitFor(() => sender.configuration.websocketProvider.status === 'connected');
});

test('a browser origin outside the allowed list cannot open a WebSocket', OPTIONS, async (t) => {
	const { server } = await setup(t, FAST, silentLogger(), { allowedOrigins: ['http://app.test'] });
	const url = `ws://127.0.0.1:${server.address.port}`;

	function open(origin) {
		return new Promise((resolve) => {
			const socket = new WebSocket(url, origin === undefined ? {} : { origin });
			socket.on('open', () => {
				socket.close();
				resolve('open');
			});
			socket.on('unexpected-response', (_request, response) => resolve(response.statusCode));
			socket.on('error', () => resolve('error'));
		});
	}

	assert.equal(await open('http://evil.test'), 403);
	assert.equal(await open('http://app.test'), 'open');
	assert.equal(await open(undefined), 'open');
});

test('a lock that Gaia cannot answer makes editors read-only rather than leaving them editable', OPTIONS, async (t) => {
	const logger = silentLogger();
	const { gaia, server } = await setup(t, FAST, logger);
	const writer = await connect(t, server, 'writer-a');
	gaia.outage(500);

	assert.equal((await notifyAccess(server, 'doc-1', 'locked')).status, 202);
	await waitFor(() => writer.messages.length > 0, 1000);
	gaia.outage(null);

	assert.deepEqual(writer.messages, [{ type: 'access', readOnly: true, reason: 'locked' }]);
	assert.ok(logger.errors.some((message) => /doc:doc-1 access not re-checked/.test(message)));
	assert.deepEqual(writer.closes, []);
});

test('a connection that leaves during the re-check is not touched', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const leaving = await connect(t, server, 'writer-a');
	const staying = await connect(t, server, 'writer-b');
	gaia.addDoc('doc-1', { locked: true });
	gaia.delay(300);

	assert.equal((await notifyAccess(server, 'doc-1', 'locked')).status, 202);
	leaving.close();
	await waitFor(() => staying.messages.length > 0);
	gaia.delay(0);

	assert.deepEqual(leaving.messages, []);
	assert.equal(server.documents.get(DOC).getConnectionsCount(), 1);
});

test('other internal paths are 404 and an oversized body is 413', OPTIONS, async (t) => {
	const { server } = await setup(t);
	const base = `http://127.0.0.1:${server.address.port}`;

	const unknown = await fetch(`${base}/internal/other`, { method: 'POST', headers: { 'X-Collab-Secret': SECRET } });
	assert.equal(unknown.status, 404);
	const large = await fetch(`${base}/internal/docs/doc-1/access`, {
		method: 'POST',
		headers: { 'X-Collab-Secret': SECRET, 'Content-Type': 'application/json' },
		body: JSON.stringify({ reason: 'locked', padding: 'x'.repeat(10000) })
	});
	assert.equal(large.status, 413);
});

/**
 * A stored state as Gaia holds it (base64): paragraphs with the given block
 * ids (undefined for none) and, unless null, a stored schema version.
 */
function storedState(blockIds, schemaVersion = null) {
	const ydoc = new Y.Doc();
	const paragraphs = blockIds.map((blockId, index) => {
		const paragraph = new Y.XmlElement('paragraph');
		if (blockId !== undefined) {
			paragraph.setAttribute('blockId', blockId);
		}
		paragraph.insert(0, [new Y.XmlText(`block ${index}`)]);
		return paragraph;
	});
	ydoc.getXmlFragment('default').insert(0, paragraphs);
	if (schemaVersion !== null) {
		ydoc.getMap('meta').set('schemaVersion', schemaVersion);
	}
	return Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString('base64');
}

function blockIdsOf(ydoc) {
	return ydoc.getXmlFragment('default').toArray().map((block) => block.getAttribute('blockId'));
}

function decoded(state) {
	const ydoc = new Y.Doc();
	Y.applyUpdate(ydoc, new Uint8Array(Buffer.from(state, 'base64')));
	return ydoc;
}

test('every client is told the schema version on connect', OPTIONS, async (t) => {
	const { server } = await setup(t);
	const writer = await connect(t, server, 'writer-a');
	const reader = await connect(t, server, 'reader');

	await waitFor(() => writer.schemas.length > 0 && reader.schemas.length > 0);
	assert.deepEqual(writer.schemas, [{ type: 'schema', version: 2 }]);
	assert.deepEqual(reader.schemas, [{ type: 'schema', version: 2 }]);
});

test('a version 0 doc is migrated and saved once before it syncs; loading it again saves nothing', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000 });
	gaia.addContent({ docId: 'doc-1', projectId: 'project-1', state: storedState(['aaaaaaaaaaaa', 'aaaaaaaaaaaa', undefined]) });

	const writer = await connect(t, server, 'writer-a');

	assert.equal(gaia.writes().length, 1);
	const saved = decoded(contentRow(gaia).state);
	assert.equal(saved.getMap('meta').get('schemaVersion'), 2);
	const ids = blockIdsOf(saved);
	assert.equal(ids.length, 3);
	assert.equal(new Set(ids).size, 3);
	assert.equal(ids[0], 'aaaaaaaaaaaa');
	assert.match(ids[1], /^[0-9a-z]{12}$/);
	assert.deepEqual(blockIdsOf(writer.document), ids);
	assert.equal(writer.document.getMap('meta').get('schemaVersion'), 2);

	writer.close();
	await waitFor(() => server.getDocumentsCount() === 0);
	const writesBefore = gaia.writes().length;
	const again = await connect(t, server, 'writer-a');
	await sleep(200);

	assert.equal(gaia.writes().length, writesBefore);
	assert.deepEqual(blockIdsOf(again.document), ids);
});

test('a migration loaded by a reader is saved when a writer joins', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	gaia.addContent({ docId: 'doc-1', projectId: 'project-1', state: storedState([undefined]) });

	const reader = await connect(t, server, 'reader');
	assert.equal(gaia.writes().length, 0);
	assert.equal(reader.document.getMap('meta').get('schemaVersion'), 2);

	await connect(t, server, 'writer-a');
	await waitFor(() => gaia.writes().length === 1);
	assert.equal(decoded(contentRow(gaia).state).getMap('meta').get('schemaVersion'), 2);
});

test('a doc written by a newer schema is refused with 4409 and never saved', OPTIONS, async (t) => {
	const logger = silentLogger();
	const { gaia, server } = await setup(t, FAST, logger);
	const state = storedState(['aaaaaaaaaaaa', 'aaaaaaaaaaaa'], 3);
	gaia.addContent({ docId: 'doc-1', projectId: 'project-1', state });

	const writer = await connect(t, server, 'writer-a', DOC, { waitForSync: false });
	const reader = await connect(t, server, 'reader', DOC, { waitForSync: false });
	await waitFor(() => writer.closes.length > 0 && reader.closes.length > 0);

	for (const provider of [writer, reader]) {
		assert.deepEqual(provider.closes[0], { code: 4409, reason: 'schema too new' });
		assert.equal(provider.document.getXmlFragment('default').length, 0);
		assert.deepEqual(provider.schemas, []);
	}
	await sleep(300);
	assert.equal(writer.closes.length, 1, 'the provider did not reconnect');
	await waitFor(() => server.getDocumentsCount() === 0);
	await sleep(200);

	assert.equal(gaia.writes().length, 0);
	assert.equal(contentRow(gaia).state, state);
	assert.ok(logger.errors.includes('collab: doc:doc-1 refused, schema version 3 is newer than 2'));
});

function versionRows(gaia) {
	return [...gaia.versions.values()].map((row) => row.attributes);
}

function versionCreates(gaia) {
	return gaia.requests.filter((request) => request.method === 'POST' && request.path.startsWith('/api/v1/docversion'));
}

test('an auto version is taken after the idle time when the doc changed, and none without changes', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 300 });
	const writer = await connect(t, server, 'writer-a');
	await sleep(500);
	assert.equal(gaia.versions.size, 0);

	write(writer, 'first draft');
	await waitFor(() => gaia.versions.size === 1);
	const [version] = versionRows(gaia);
	const state = gaia.versionStates.get(version.stateId).attributes;
	assert.equal(version.kind, 'auto');
	assert.equal(version.docId, 'doc-1');
	assert.equal(version.schemaVersion, 2);
	assert.equal(state.byteSize, state.state.length);
	const ydoc = new Y.Doc();
	Y.applyUpdate(ydoc, Buffer.from(state.state, 'base64'));
	assert.match(ydoc.getXmlFragment('default').toString(), /first draft/);

	await sleep(600);
	assert.equal(gaia.versions.size, 1);
});

test('an auto version is taken when the last client leaves if the doc changed, and not otherwise', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, versionIdleMs: 60000 });
	const writer = await connect(t, server, 'writer-a');
	write(writer, 'leaving words');
	writer.close();
	await waitFor(() => gaia.versions.size === 1 && server.getDocumentsCount() === 0);
	assert.equal(versionRows(gaia)[0].kind, 'auto');

	const again = await connect(t, server, 'writer-a');
	again.close();
	await waitFor(() => server.getDocumentsCount() === 0);
	await sleep(200);
	assert.equal(gaia.versions.size, 1);
});

test('no auto version is taken while the doc is locked', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, versionIdleMs: 1000 });
	const writer = await connect(t, server, 'writer-a');
	write(writer, 'before the lock');
	gaia.lockDoc('doc-1', true);
	assert.equal((await notifyAccess(server, 'doc-1', 'locked')).status, 202);
	await waitFor(() => server.contentStore.isLocked(DOC), 1000);

	await sleep(1200);
	writer.close();
	await waitFor(() => server.getDocumentsCount() === 0);
	await sleep(200);
	assert.equal(gaia.versions.size, 0);
	assert.equal(versionCreates(gaia).length, 0);
});

test('a failed auto version is logged and retried until Gaia takes it; content saves go on', OPTIONS, async (t) => {
	const logger = silentLogger();
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 200, saveRetryMs: [100] }, logger);
	const writer = await connect(t, server, 'writer-a');
	gaia.failNextCreates(2, 500);

	write(writer, 'retried');
	await waitFor(() => gaia.versions.size === 1);
	assert.ok(logger.errors.includes('collab: doc:doc-1 auto version not saved (gaia docversionstate create answered 500)'));
	assert.ok(logger.errors.every((message) => !message.includes('writer-a') && !message.includes('retried')));
	assert.match(Buffer.from(contentRow(gaia).state, 'base64').toString('latin1'), /retried/);
	assert.equal(gaia.versionStates.size, 1);
});

test('a retried auto version reuses the snapshot already saved when only the version row failed', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 200, saveRetryMs: [100] }, silentLogger());
	const writer = await connect(t, server, 'writer-a');
	gaia.failNextVersionRows(1);

	write(writer, 'once');
	await waitFor(() => gaia.versions.size === 1);
	assert.equal(gaia.versionStates.size, 1);
});

test('an auto version is written with the next writer when Gaia refuses a token with 403', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 600 });
	const a = await connect(t, server, 'writer-a');
	await connect(t, server, 'writer-b');

	write(a, 'rotated');
	// The content save (latest writer first) goes through before the token is refused.
	await waitFor(() => contentRow(gaia)?.state);
	gaia.refuseWrites('writer-b', 403);
	await waitFor(() => gaia.versions.size === 1);

	const tokens = versionCreates(gaia).map((request) => request.headers.authorization);
	assert.deepEqual(tokens, ['Bearer writer-b', 'Bearer writer-a', 'Bearer writer-a']);
	assert.equal(gaia.versionStates.size, 1);
});

function request(provider, message) {
	provider.sendStateless(JSON.stringify(message));
}

function versionReply(provider, count = 1) {
	return waitFor(() => provider.messages.filter((m) => m.type.startsWith('version.')).length >= count)
		.then(() => provider.messages.filter((m) => m.type.startsWith('version.'))[count - 1]);
}

test('version.name saves a named version with the requester as author and replies with its id', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000 });
	const a = await connect(t, server, 'writer-a');
	await connect(t, server, 'writer-b');

	request(a, { type: 'version.name', name: '  Draft 1  ' });
	const reply = await versionReply(a);
	assert.equal(reply.type, 'version.named');
	assert.equal(gaia.versions.size, 1);
	const [row] = versionRows(gaia);
	assert.equal(row.kind, 'named');
	assert.equal(row.name, 'Draft 1');
	assert.equal(reply.versionId, [...gaia.versions.keys()][0]);
	assert.deepEqual(versionCreates(gaia).map((r) => r.headers.authorization), ['Bearer writer-a', 'Bearer writer-a']);

	// Taken even though nothing changed since.
	request(a, { type: 'version.name', name: 'Again' });
	assert.equal((await versionReply(a, 2)).type, 'version.named');
	assert.equal(gaia.versions.size, 2);
});

test('version.name refuses a bad name, a reader and a locked doc', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000 });
	const writer = await connect(t, server, 'writer-a');
	const reader = await connect(t, server, 'reader');
	const lockedWriter = await connect(t, server, 'writer-a', 'doc:doc-locked');

	for (const name of ['', '   ', 5, undefined, 'x'.repeat(201)]) {
		request(writer, { type: 'version.name', name });
	}
	await waitFor(() => writer.messages.length === 5);
	assert.deepEqual(writer.messages.map((m) => m.code), Array(5).fill('invalid'));

	request(writer, { type: 'version.name', name: 'x'.repeat(200) });
	assert.equal((await versionReply(writer, 6)).type, 'version.named');

	request(reader, { type: 'version.name', name: 'nope' });
	assert.deepEqual(await versionReply(reader), { type: 'version.failed', code: 'forbidden' });

	request(lockedWriter, { type: 'version.name', name: 'nope' });
	assert.deepEqual(await versionReply(lockedWriter), { type: 'version.failed', code: 'doc_locked' });
	assert.equal(gaia.versions.size, 1);
});

test('version.name works for a user with no doc rows and is forbidden for one whose doc.update row denies', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000 });
	gaia.addUser('no-rows', { id: 'user-n', permissions: {} });
	gaia.addUser('update-denied', { id: 'user-d', permissions: { 'doc.update': 0 } });
	const plain = await connect(t, server, 'no-rows');
	const denied = await connect(t, server, 'update-denied');
	const lockedPlain = await connect(t, server, 'no-rows', 'doc:doc-locked');

	request(plain, { type: 'version.name', name: 'Draft' });
	assert.equal((await versionReply(plain)).type, 'version.named');

	request(denied, { type: 'version.name', name: 'nope' });
	assert.deepEqual(await versionReply(denied), { type: 'version.failed', code: 'forbidden' });

	request(lockedPlain, { type: 'version.name', name: 'nope' });
	assert.deepEqual(await versionReply(lockedPlain), { type: 'version.failed', code: 'doc_locked' });
	assert.equal(gaia.versions.size, 1);
});

test('version.name answers failed when Gaia refuses, and works when asked again', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000, saveRetryMs: [100] });
	const writer = await connect(t, server, 'writer-a');
	gaia.failNextCreates(1, 500);
	request(writer, { type: 'version.name', name: 'Draft' });
	assert.deepEqual(await versionReply(writer), { type: 'version.failed', code: 'failed' });
	assert.equal(gaia.versions.size, 0);

	request(writer, { type: 'version.name', name: 'Draft' });
	assert.equal((await versionReply(writer, 2)).type, 'version.named');
});

test('garbage and unknown stateless messages are ignored and only the type is logged', OPTIONS, async (t) => {
	const logger = silentLogger();
	const logs = [];
	logger.info = (message) => logs.push(message);
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000 }, logger);
	const writer = await connect(t, server, 'writer-a');
	writer.sendStateless('not json');
	writer.sendStateless('null');
	writer.sendStateless('[1]');
	request(writer, { type: 'nope', secret: 'hunter2' });
	request(writer, { type: 'version.name', name: 'ok' });
	assert.equal((await versionReply(writer)).type, 'version.named');
	assert.equal(writer.messages.length, 1);
	assert.equal(gaia.versions.size, 1);
	assert.ok(logs.some((message) => message.includes('"nope"')));
	assert.ok(logs.every((message) => !message.includes('hunter2')));
});

function writeBlock(provider, content, blockId) {
	const fragment = provider.document.getXmlFragment('default');
	const paragraph = new Y.XmlElement('paragraph');
	paragraph.setAttribute('blockId', blockId);
	const xmlText = new Y.XmlText();
	xmlText.insert(0, content);
	paragraph.insert(0, [xmlText]);
	fragment.insert(fragment.length, [paragraph]);
}

function messagesOf(provider, type) {
	return provider.messages.filter((m) => m.type === type);
}

async function restoreReply(provider, count = 1) {
	await waitFor(() => messagesOf(provider, 'restore.result').length >= count);
	return messagesOf(provider, 'restore.result')[count - 1];
}

async function nameVersion(provider, name = 'Draft') {
	const count = messagesOf(provider, 'version.named').length + 1;
	request(provider, { type: 'version.name', name });
	await waitFor(() => messagesOf(provider, 'version.named').length >= count);
	return messagesOf(provider, 'version.named')[count - 1].versionId;
}

function liveDoc(server, name = DOC) {
	return server.documents.get(name);
}

function liveFragment(server, name = DOC) {
	return liveDoc(server, name).getXmlFragment('default');
}

test('restore applies a version as a minimal diff: unchanged blocks keep their Yjs items, meta stays, nobody is disconnected', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 300, versionIdleMs: 60000 });
	const a = await connect(t, server, 'writer-a');
	const b = await connect(t, server, 'writer-b');
	writeBlock(a, 'kept paragraph', 'block-1');
	writeBlock(a, 'old words', 'block-2');
	await waitFor(() => liveFragment(server).length === 2);
	const v1 = await nameVersion(a, 'Before');

	a.document.transact(() => {
		const second = a.document.getXmlFragment('default').get(1).get(0);
		second.delete(0, 3);
		second.insert(0, 'new');
	});
	writeBlock(a, 'added later', 'block-3');
	a.document.getMap('meta').set('title', 'after v1');
	await waitFor(() => liveFragment(server).length === 3 && liveDoc(server).getMap('meta').get('title') === 'after v1'
		&& liveFragment(server).toString().includes('new words'));
	const keptItem = liveFragment(server).get(0);
	const keptText = keptItem.get(0);

	request(a, { type: 'restore', versionId: v1, ref: 'r-1' });
	const reply = await restoreReply(a);
	await waitFor(() => messagesOf(b, 'restored').length === 1 && messagesOf(a, 'restored').length === 1);

	const rows = [...gaia.versions.entries()];
	assert.deepEqual(rows.map(([, row]) => row.attributes.kind), ['named', 'auto', 'restore']);
	const [restoreId, restoreRow] = rows[2];
	assert.deepEqual(reply, { type: 'restore.result', ref: 'r-1', ok: true, versionId: restoreId });
	assert.equal(restoreRow.attributes.restoredFromId, v1);
	assert.equal(versionCreates(gaia).at(-1).headers.authorization, 'Bearer writer-a');
	assert.deepEqual(messagesOf(b, 'restored'), [{ type: 'restored', versionId: v1, by: 'user-a' }]);

	const fragment = liveFragment(server);
	assert.equal(fragment.length, 2);
	assert.equal(fragment.get(0), keptItem);
	assert.equal(fragment.get(0).get(0), keptText);
	assert.equal(fragment.get(0).getAttribute('blockId'), 'block-1');
	assert.equal(fragment.get(1).getAttribute('blockId'), 'block-2');
	assert.match(fragment.toString(), /kept paragraph.*old words/);
	assert.doesNotMatch(fragment.toString(), /added later|new words/);
	assert.equal(liveDoc(server).getMap('meta').get('title'), 'after v1');

	await waitFor(() => text(a) === fragment.toString() && text(b) === fragment.toString());
	assert.deepEqual(a.closes, []);
	assert.deepEqual(b.closes, []);
	// Still editing after the restore.
	write(b, 'after restore');
	await waitFor(() => text(a).includes('after restore'));
	// The content save and the render pick the restore up as a change.
	await waitFor(() => /old words/.test(contentRow(gaia)?.html ?? ''));
});

test('a restore with no changes since its version takes no version before it', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000 });
	const a = await connect(t, server, 'writer-a');
	write(a, 'steady');
	await waitFor(() => liveFragment(server).length === 1);
	const v1 = await nameVersion(a);

	request(a, { type: 'restore', versionId: v1, ref: 'r' });
	assert.equal((await restoreReply(a)).ok, true);
	assert.deepEqual(versionRows(gaia).map((row) => row.kind), ['named', 'restore']);
});

test('restore refuses a reader, a locked doc, an unknown version, a version of another doc and a newer schema', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000 });
	gaia.addDoc('doc-2', { projectId: 'project-1' });
	const writer = await connect(t, server, 'writer-a');
	const reader = await connect(t, server, 'reader');
	const lockedWriter = await connect(t, server, 'writer-a', 'doc:doc-locked');
	write(writer, 'current');
	await waitFor(() => liveFragment(server).length === 1);
	const own = await nameVersion(writer);

	const other = await connect(t, server, 'writer-a', 'doc:doc-2');
	const otherVersion = await nameVersion(other);
	const newer = new Y.Doc();
	newer.getMap('meta').set('schemaVersion', 3);
	const newerState = Buffer.from(Y.encodeStateAsUpdate(newer)).toString('base64');
	const tooNew = gaia.addVersion({ docId: 'doc-1', state: newerState, schemaVersion: 3 });
	const tooNewInState = gaia.addVersion({ docId: 'doc-1', state: newerState, schemaVersion: 3 });
	const before = gaia.versions.size;

	request(reader, { type: 'restore', versionId: own, ref: 'a' });
	assert.deepEqual(await restoreReply(reader), { type: 'restore.result', ref: 'a', ok: false, code: 'forbidden' });
	request(lockedWriter, { type: 'restore', versionId: own, ref: 'b' });
	assert.deepEqual(await restoreReply(lockedWriter), { type: 'restore.result', ref: 'b', ok: false, code: 'doc_locked' });

	const cases = [['missing', 'not_found'], [5, 'not_found'], [otherVersion, 'not_found'], [tooNew, 'schema_version'], [tooNewInState, 'schema_version']];
	for (const [index, [versionId]] of cases.entries()) {
		request(writer, { type: 'restore', versionId, ref: `c${index}` });
	}
	await waitFor(() => messagesOf(writer, 'restore.result').length === cases.length);
	assert.deepEqual(messagesOf(writer, 'restore.result').map((m) => [m.ref, m.ok, m.code]),
		cases.map(([, code], index) => [`c${index}`, false, code]));
	assert.equal(gaia.versions.size, before);
	assert.match(liveFragment(server).toString(), /current/);
	assert.equal(messagesOf(writer, 'restored').length, 0);
});

test('a restore whose version cannot be saved answers versionId null and saves it later', OPTIONS, async (t) => {
	const logger = silentLogger();
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000, saveRetryMs: [100] }, logger);
	const a = await connect(t, server, 'writer-a');
	write(a, 'once');
	await waitFor(() => liveFragment(server).length === 1);
	const v1 = await nameVersion(a);

	gaia.failNextCreates(1, 500);
	request(a, { type: 'restore', versionId: v1, ref: 'r' });
	assert.deepEqual(await restoreReply(a), { type: 'restore.result', ref: 'r', ok: true, versionId: null });
	await waitFor(() => gaia.versions.size === 2);
	const restoreRow = versionRows(gaia)[1];
	assert.equal(restoreRow.kind, 'restore');
	assert.equal(restoreRow.restoredFromId, v1);
	assert.ok(logger.errors.includes('collab: doc:doc-1 restore version not saved (gaia docversionstate create answered 500)'));
	assert.ok(logger.errors.every((message) => !message.includes('writer-a') && !message.includes('once')));
});

test('a pending restore version is dropped when a later restore saves its own', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000, saveRetryMs: [300] }, silentLogger());
	const a = await connect(t, server, 'writer-a');
	write(a, 'one');
	await waitFor(() => liveFragment(server).length === 1);
	const v1 = await nameVersion(a);
	write(a, 'two');
	await waitFor(() => liveFragment(server).length === 2);
	const v2 = await nameVersion(a);

	gaia.failNextCreates(1, 500);
	request(a, { type: 'restore', versionId: v1, ref: 'r1' });
	assert.equal((await restoreReply(a)).versionId, null);
	request(a, { type: 'restore', versionId: v2, ref: 'r2' });
	await waitFor(() => messagesOf(a, 'restore.result').length === 2);
	assert.notEqual(messagesOf(a, 'restore.result')[1].versionId, null);

	await new Promise((resolve) => setTimeout(resolve, 600));
	assert.equal(versionRows(gaia).filter((row) => row.restoredFromId === v1).length, 0);
	assert.match(liveFragment(server).toString(), /two/);
});

test('a restore is refused with failed, and nothing restored, when the version before it cannot be saved', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { ...FAST, renderIdleMs: 60000, versionIdleMs: 60000 }, silentLogger());
	const a = await connect(t, server, 'writer-a');
	write(a, 'first');
	await waitFor(() => liveFragment(server).length === 1);
	const v1 = await nameVersion(a);
	write(a, 'second');
	await waitFor(() => liveFragment(server).length === 2);

	gaia.failNextCreates(10, 500);
	request(a, { type: 'restore', versionId: v1, ref: 'r' });
	assert.deepEqual(await restoreReply(a), { type: 'restore.result', ref: 'r', ok: false, code: 'failed' });
	assert.match(liveFragment(server).toString(), /second/);
	assert.equal(gaia.versions.size, 1);
});
