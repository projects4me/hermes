const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const WebSocket = require('ws');

// The browser provider expects a global Web Crypto, which Node 18 does not have.
globalThis.crypto ??= require('node:crypto').webcrypto;

const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');
const { createCollabServer } = require('../src/collab-server');
const { startStubGaia, WRITER, READER } = require('./support/stub-gaia');

const SECRET = 'test-secret';
const FAST = { debounceMs: 50, maxDebounceMs: 200, renderIdleMs: 300, connectionTimeoutMs: 1000, finalSaveRetryMs: [100, 100] };
const AGENT = { 'doc.get': 1 };

function silentLogger() {
	const logs = [];
	return { logs, error: (message) => logs.push(message), info: (message) => logs.push(message) };
}

/** Cleanups run last-in first-out: clients leave before the server stops, the server before Gaia. */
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

async function setup(t, { agentLimits = {} } = {}) {
	const gaia = await startStubGaia();
	cleanups(t).push(() => gaia.close());
	gaia.addDoc('doc-1', { aiMode: 'mine' });
	gaia.addDoc('doc-everywhere', { aiMode: 'everywhere' });
	gaia.addDoc('doc-asked', { aiMode: 'asked' });
	gaia.addDoc('doc-off', { aiMode: 'off' });
	gaia.addDoc('doc-none', {});
	gaia.addDoc('doc-locked', { aiMode: 'mine', locked: true });
	gaia.addUser('writer-a', { id: 'user-a', permissions: WRITER });
	gaia.addUser('reader', { id: 'user-r', permissions: READER });
	gaia.addUser('agent-token', { id: 'agent-1', permissions: AGENT });
	gaia.addUser('agent-2-token', { id: 'agent-2', permissions: AGENT });
	gaia.addUser('other-docs-token', { id: 'agent-4', permissions: AGENT, docIds: ['doc-other'] });
	gaia.addAssist('req-1', { docId: 'doc-1', agentUserId: 'agent-1', requestedBy: 'user-a' });
	const logger = silentLogger();
	const server = createCollabServer({ gaiaUrl: gaia.url, port: 0, secret: SECRET, timings: FAST, agentLimits, logger });
	await server.listen(0);
	cleanups(t).push(() => server.destroy());
	return { gaia, server, logger };
}

/** Connects a person and resolves once synced. */
function person(t, server, token, name = 'doc:doc-1') {
	return new Promise((resolve, reject) => {
		const socket = new HocuspocusProviderWebsocket({
			url: `ws://127.0.0.1:${server.address.port}`, WebSocketPolyfill: WebSocket, quiet: true
		});
		const provider = new HocuspocusProvider({
			websocketProvider: socket,
			name,
			token,
			document: new Y.Doc(),
			quiet: true,
			onSynced: () => resolve(provider),
			onAuthenticationFailed: ({ reason }) => reject(new Error(`authentication failed: ${reason}`))
		});
		provider.leave = () => {
			provider.destroy();
			socket.destroy();
		};
		cleanups(t).push(provider.leave);
	});
}

function writeBlock(provider, content, blockId) {
	const paragraph = new Y.XmlElement('paragraph');
	paragraph.setAttribute('blockId', blockId);
	const text = new Y.XmlText();
	text.insert(0, content);
	paragraph.insert(0, [text]);
	const fragment = provider.document.getXmlFragment('default');
	fragment.insert(fragment.length, [paragraph]);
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

/** Opens a raw agent socket on /intents, collecting its frames; `closed` resolves with the close event. */
async function agent(t, server) {
	const ws = new WebSocket(`ws://127.0.0.1:${server.address.port}/intents`);
	const frames = [];
	const client = { ws, frames };
	client.closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
	ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
	client.send = (message) => ws.send(JSON.stringify(message));
	client.next = async (predicate) => {
		await waitFor(() => frames.some(predicate));
		return frames.find(predicate);
	};
	client.reply = (ref) => client.next((frame) => frame.ref === ref);
	cleanups(t).push(() => ws.terminate());
	await new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('error', reject);
	});
	return client;
}

function observe(overrides = {}) {
	return { type: 'hello', observe: true, protocolVersion: 1, schemaVersion: 2, docId: 'doc-1', token: 'agent-token', ...overrides };
}

function hello(overrides = {}) {
	return { type: 'hello', protocolVersion: 1, schemaVersion: 2, docId: 'doc-1', requestId: 'req-1', token: 'agent-token', ...overrides };
}

/** Sends a hello and resolves with the agent once `ready` (and its `snapshot`) or an `error` arrived. */
async function open(t, server, message) {
	const client = await agent(t, server);
	client.send(message);
	client.ready = await client.next((frame) => frame.type === 'ready' || frame.type === 'error');
	if (client.ready.type === 'ready') {
		client.snapshot = await client.next((frame) => frame.type === 'snapshot');
	}
	return client;
}

function notifyAccess(server, docId, reason) {
	return fetch(`http://127.0.0.1:${server.address.port}/internal/docs/${docId}/access`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Collab-Secret': SECRET },
		body: JSON.stringify({ reason })
	});
}

test('an observe session gets ready without a request or checkpoint, a snapshot and the changes people make', async (t) => {
	const { server, gaia, logger } = await setup(t);
	const writer = await person(t, server, 'writer-a');
	writeBlock(writer, 'Contacts are kept', 'block0000001');
	await waitFor(() => server.documents.get('doc:doc-1')?.getXmlFragment('default').length === 1);

	const session = await open(t, server, observe());
	assert.equal(session.ready.type, 'ready');
	assert.equal(session.ready.observe, true);
	assert.equal(session.ready.actedFor, null);
	assert.equal(session.ready.checkpointVersionId, null);
	assert.match(session.ready.sessionId, /^[0-9a-f-]{36}$/);
	assert.deepEqual(session.snapshot.blocks.map((block) => block.text), ['Contacts are kept']);
	assert.equal(gaia.versions.size, 0);
	assert.ok(!gaia.requests.some((request) => request.path.startsWith('/api/v1/docassist')));

	writeBlock(writer, 'Second', 'block0000002');
	const changes = await session.next((frame) => frame.type === 'changes');
	assert.deepEqual(changes.origin, ['person']);
	assert.deepEqual(changes.blocks.map((block) => [block.op, block.blockId]), [['upsert', 'block0000002']]);
	assert.ok(logger.logs.every((line) => !line.includes('agent-token')));
});

test('an observe session opens with only a reader connected, in mine or everywhere mode', async (t) => {
	const { server } = await setup(t);
	await person(t, server, 'reader');
	await person(t, server, 'reader', 'doc:doc-everywhere');
	assert.equal((await open(t, server, observe())).ready.type, 'ready');
	assert.equal((await open(t, server, observe({ docId: 'doc-everywhere' }))).ready.type, 'ready');
});

test('an observe session refuses every write with read_only and stays open; stop ends it', async (t) => {
	const { server } = await setup(t);
	const writer = await person(t, server, 'writer-a');
	writeBlock(writer, 'Hello', 'block0000001');
	await waitFor(() => server.documents.get('doc:doc-1')?.getXmlFragment('default').length === 1);
	const session = await open(t, server, observe());
	const readSet = session.snapshot.blocks.map(({ blockId, hash }) => ({ blockId, hash }));

	const writes = [
		{ type: 'propose', ref: 'w1', readSet, changes: [{ op: 'replaceText', blockId: 'block0000001', from: 0, to: 5, text: 'Hi' }] },
		{ type: 'note', ref: 'w2', readSet, blockId: 'block0000001', text: 'Check this' },
		{ type: 'lease', ref: 'w3', readSet, blockIds: ['block0000001'] },
		{ type: 'lease.release', ref: 'w4', leaseId: 'x' },
		{ type: 'stream.start', ref: 'w5', readSet, anchor: { blockId: 'block0000001', position: 'after' } },
		{ type: 'stream.update', ref: 'w6', streamId: 'x', content: [] },
		{ type: 'stream.end', ref: 'w7', streamId: 'x' },
		{ type: 'stream.cancel', ref: 'w8', streamId: 'x' }
	];
	for (const write of writes) {
		session.send(write);
		const reply = await session.reply(write.ref);
		assert.equal(reply.type, 'error', write.type);
		assert.equal(reply.code, 'read_only', write.type);
	}
	session.send({ type: 'nonsense', ref: 'u1' });
	assert.equal((await session.reply('u1')).code, 'bad_message');
	assert.equal(server.documents.get('doc:doc-1').getXmlFragment('default').length, 1);

	session.send({ type: 'stop', ref: 's1', reason: 'done' });
	assert.equal((await session.reply('s1')).type, 'ok');
	assert.equal((await session.closed).code, 1000);
	assert.deepEqual(session.frames.at(-1), { type: 'stopped', reason: 'done' });
});

test('observe is refused for asked, off and unset modes, and for the token, the doc and the hello shape', async (t) => {
	const { server } = await setup(t);
	for (const name of ['doc:doc-1', 'doc:doc-asked', 'doc:doc-off', 'doc:doc-none']) {
		await person(t, server, 'writer-a', name);
	}
	const cases = [
		[observe({ docId: 'doc-asked' }), 'ai_mode', 4403, { aiMode: 'asked' }],
		[observe({ docId: 'doc-off' }), 'ai_mode', 4403, { aiMode: 'off' }],
		[observe({ docId: 'doc-none' }), 'ai_mode', 4403, { aiMode: 'asked' }],
		[observe({ token: 'unknown' }), 'unauthenticated', 4401],
		[observe({ token: 'other-docs-token' }), 'forbidden', 4403],
		[observe({ docId: 'doc-locked' }), 'doc_locked', 4403],
		[observe({ requestId: 'req-1' }), 'bad_message', 4400],
		[observe({ observe: 'yes' }), 'bad_message', 4400],
		[observe({ protocolVersion: 2 }), 'protocol_version', 4409],
		[observe({ docId: 'doc-everywhere' }), 'no_writer', 4403]
	];
	for (const [message, code, closeCode, details] of cases) {
		const client = await agent(t, server);
		client.send(message);
		const closed = await client.closed;
		const error = client.frames.find((frame) => frame.type === 'error');
		assert.equal(error?.code, code, `${JSON.stringify(message)} → ${code}`);
		assert.equal(closed.code, closeCode, `${code} closes ${closeCode}`);
		if (details) {
			assert.deepEqual(error.details, details);
		}
		assert.ok(!client.frames.some((frame) => frame.type === 'ready'));
	}
});

test('an observe session ends with ai_mode when a re-check finds the mode left mine and everywhere', async (t) => {
	for (const aiMode of ['asked', 'off']) {
		const { server, gaia } = await setup(t);
		await person(t, server, 'writer-a');
		const session = await open(t, server, observe());
		gaia.setAiMode('doc-1', aiMode);
		assert.equal((await notifyAccess(server, 'doc-1', 'access')).status, 202);
		assert.equal((await session.closed).code, 4403);
		assert.deepEqual(session.frames.at(-1), { type: 'stopped', reason: 'ai_mode' });
	}
});

test('an observe session ends on access loss, lock and unload, as regular sessions do', { timeout: 15000 }, async (t) => {
	const cases = [
		{ stop: 'access_lost', code: 4403, reason: 'access', change: (gaia) => gaia.removeUser('agent-token') },
		{ stop: 'locked', code: 4403, reason: 'locked', change: (gaia) => gaia.lockDoc('doc-1', true) },
		{ stop: 'deleted', code: 1000, reason: 'deleted', change: (gaia) => gaia.deleteDoc('doc-1') }
	];
	for (const { stop, code, reason, change } of cases) {
		const { server, gaia } = await setup(t);
		await person(t, server, 'writer-a');
		const session = await open(t, server, observe());
		change(gaia);
		await notifyAccess(server, 'doc-1', reason);
		assert.equal((await session.closed).code, code, stop);
		assert.deepEqual(session.frames.at(-1), { type: 'stopped', reason: stop });
	}

	const { server } = await setup(t);
	const writer = await person(t, server, 'writer-a');
	const session = await open(t, server, observe());
	writer.leave();
	assert.equal((await session.closed).code, 1000);
	assert.deepEqual(session.frames.at(-1), { type: 'stopped', reason: 'unloaded' });
});

test('a re-check that keeps the mode keeps the observe session', async (t) => {
	const { server, gaia } = await setup(t);
	await person(t, server, 'writer-a');
	const session = await open(t, server, observe());
	await notifyAccess(server, 'doc-1', 'access');
	await waitFor(() => gaia.requests.filter((request) => request.path === '/api/v1/doc/doc-1'
		&& request.headers.authorization === 'Bearer agent-token').length >= 2);
	await new Promise((resolve) => setTimeout(resolve, 100));
	session.send({ type: 'propose', ref: 'p1', readSet: [], changes: [] });
	assert.equal((await session.reply('p1')).code, 'read_only');
});

test('observe sessions do not count toward the agent sessions per doc, and are one per agent per doc', async (t) => {
	const { server } = await setup(t, { agentLimits: { sessionsPerDoc: 1 } });
	await person(t, server, 'writer-a');
	const observer = await open(t, server, observe());
	assert.equal(observer.ready.type, 'ready');

	const regular = await open(t, server, hello());
	assert.equal(regular.ready.type, 'ready');
	assert.equal(regular.ready.observe, undefined);

	const again = await open(t, server, observe());
	assert.equal(again.ready.code, 'too_many_sessions');
	assert.equal((await again.closed).code, 4429);

	const other = await open(t, server, observe({ token: 'agent-2-token' }));
	assert.equal(other.ready.type, 'ready');

	observer.send({ type: 'stop', ref: 's1', reason: 'done' });
	await observer.closed;
	const reopened = await open(t, server, observe());
	assert.equal(reopened.ready.type, 'ready');
});

test('the periodic re-check ends observe sessions whose mode changed, keeps them when Gaia fails, and skips the others', async () => {
	const { IntentEndpoint } = require('../src/intents/intent-endpoint');
	const { IntentError } = require('../src/intents/intent-messages');
	const answers = {
		changed: () => Promise.reject(new IntentError('ai_mode', 'Not proactive', { aiMode: 'asked' })),
		unreachable: () => Promise.reject(new Error('Gaia down')),
		regular: () => Promise.reject(new IntentError('ai_mode', 'Not proactive'))
	};
	const stopped = {};
	const fake = (name, observing) => ({
		credentials: { name },
		isObserving: () => observing,
		stopAccess: (reason) => { stopped[name] = reason; }
	});
	const endpoint = new IntentEndpoint({ checkAccess: ({ name }) => answers[name](), logger: silentLogger() });
	[fake('changed', true), fake('unreachable', true), fake('regular', false)].forEach((session) => endpoint.sessions.add(session));

	await endpoint.refreshObservers();
	assert.deepEqual(stopped, { changed: 'ai_mode' });
});

test('the re-check timer ends a changed observer by itself, does not overlap a slow tick, and stops on closeAll', async () => {
	const { IntentEndpoint } = require('../src/intents/intent-endpoint');
	const { IntentError } = require('../src/intents/intent-messages');
	let checks = 0;
	let release;
	const slow = new Promise((resolve) => { release = resolve; });
	const stopped = [];
	const endpoint = new IntentEndpoint({
		checkAccess: async () => {
			checks++;
			await slow;
			throw new IntentError('ai_mode', 'Not proactive');
		},
		observeRefreshMs: 20,
		logger: silentLogger()
	});
	const session = { credentials: {}, isObserving: () => true, shutdown() {} };
	session.stopAccess = (reason) => {
		stopped.push(reason);
		session.isObserving = () => false;
	};
	endpoint.sessions.add(session);
	endpoint.startRefresh();
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.equal(checks, 1);
	release();
	await waitFor(() => stopped.length > 0);
	assert.deepEqual(stopped, ['ai_mode']);

	endpoint.closeAll();
	assert.equal(endpoint.refreshTimer, null);
});

test('an observe hello whose agent leaves while it opens frees its slot', async (t) => {
	const { server, gaia } = await setup(t);
	await person(t, server, 'writer-a');
	gaia.delay(300);
	const leaving = await agent(t, server);
	leaving.send(observe());
	await new Promise((resolve) => setTimeout(resolve, 50));
	leaving.ws.terminate();
	await new Promise((resolve) => setTimeout(resolve, 800));
	gaia.delay(0);
	assert.equal((await open(t, server, observe())).ready.type, 'ready');
});
