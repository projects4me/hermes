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

async function setup(t, { timings = {}, agentLimits = {} } = {}) {
	const gaia = await startStubGaia();
	cleanups(t).push(() => gaia.close());
	gaia.addDoc('doc-1', { projectId: 'project-1' });
	gaia.addDoc('doc-locked', { projectId: 'project-1', locked: true });
	gaia.addUser('writer-a', { id: 'user-a', permissions: WRITER });
	gaia.addUser('reader', { id: 'user-r', permissions: READER });
	gaia.addUser('agent-token', { id: 'agent-1', permissions: AGENT });
	gaia.addUser('agent-2-token', { id: 'agent-2', permissions: AGENT });
	gaia.addUser('no-get-token', { id: 'agent-3', permissions: { 'doc.get': 0, 'doc.update': 1 } });
	gaia.addUser('other-docs-token', { id: 'agent-4', permissions: AGENT, docIds: ['doc-other'] });
	gaia.addAssist('req-1', { docId: 'doc-1', agentUserId: 'agent-1', requestedBy: 'user-a' });
	gaia.addAssist('req-2', { docId: 'doc-1', agentUserId: 'agent-1', requestedBy: 'user-a' });
	gaia.addAssist('req-locked', { docId: 'doc-locked', agentUserId: 'agent-1', requestedBy: 'user-a' });
	const logger = silentLogger();
	const server = createCollabServer({
		gaiaUrl: gaia.url, port: 0, secret: SECRET, timings: { ...FAST, ...timings }, agentLimits, logger
	});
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

/**
 * Opens a raw agent socket on /intents. It collects the frames received and
 * resolves `closed` with the close code and reason.
 */
function agent(t, server, headers = {}) {
	const ws = new WebSocket(`ws://127.0.0.1:${server.address.port}/intents`, { headers });
	const frames = [];
	const client = { ws, frames };
	client.opened = new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('unexpected-response', (request, response) => reject(Object.assign(new Error('refused'), { status: response.statusCode })));
		ws.on('error', reject);
	});
	client.closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
	ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
	client.send = (message) => ws.send(typeof message === 'string' ? message : JSON.stringify(message));
	client.next = async (predicate) => {
		await waitFor(() => frames.some(predicate));
		return frames.find(predicate);
	};
	client.reply = (ref) => client.next((frame) => frame.ref === ref);
	cleanups(t).push(() => ws.terminate());
	return client;
}

function hello(overrides = {}) {
	return { type: 'hello', protocolVersion: 1, schemaVersion: 2, docId: 'doc-1', requestId: 'req-1', token: 'agent-token', ...overrides };
}

/** Sends a hello and resolves with the agent once `ready` and the first `snapshot` arrived. */
async function openSession(t, server, overrides) {
	const client = agent(t, server);
	await client.opened;
	client.send(hello(overrides));
	client.ready = await client.next((frame) => frame.type === 'ready' || frame.type === 'error');
	if (client.ready.type === 'ready') {
		client.snapshot = await client.next((frame) => frame.type === 'snapshot');
	}
	return client;
}

/** Sends a hello and resolves with the refusal: the error frame and the close event. */
async function refusal(t, server, message) {
	const client = agent(t, server);
	await client.opened;
	client.send(message);
	const closed = await client.closed;
	return { error: client.frames.find((frame) => frame.type === 'error'), closed, frames: client.frames };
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

test('an /intents request with an Origin header is refused with 403', async (t) => {
	const { server } = await setup(t);
	const client = agent(t, server, { Origin: 'http://localhost:4200' });
	await assert.rejects(client.opened, (error) => error.status === 403);
});

test('an agent with no doc permission rows passes the hello check, as the permissive default allows', async (t) => {
	const { gaia, server } = await setup(t);
	gaia.addUser('no-rows-token', { id: 'agent-5', permissions: {} });
	gaia.addAssist('req-no-rows', { docId: 'doc-1', agentUserId: 'agent-5', requestedBy: 'user-a' });
	await person(t, server, 'writer-a');

	const client = await openSession(t, server, { token: 'no-rows-token', requestId: 'req-no-rows' });

	assert.equal(client.ready.type, 'ready');
});

test('hello is required within the timeout, as JSON text', async (t) => {
	const { server } = await setup(t, { timings: { helloTimeoutMs: 150 } });
	const silent = agent(t, server);
	await silent.opened;
	assert.deepEqual(await silent.closed, { code: 4401, reason: 'hello timeout' });
	assert.equal(silent.frames[0].code, 'unauthenticated');

	const binary = agent(t, server);
	await binary.opened;
	binary.ws.send(Buffer.from([1, 2, 3]));
	assert.equal((await binary.closed).code, 4400);
	assert.equal(binary.frames[0].code, 'bad_message');

	for (const message of ['not json', { type: 'stop', ref: 'x', reason: 'done' }, hello({ docId: '' })]) {
		const { error, closed } = await refusal(t, server, typeof message === 'string' ? message : JSON.stringify(message));
		assert.equal(error.code, 'bad_message');
		assert.equal(closed.code, 4400);
	}
});

test('hello is refused for the token, the doc and the request, with the code and close of each', async (t) => {
	const { server, gaia } = await setup(t);
	gaia.addAssist('req-other-doc', { docId: 'doc-2', agentUserId: 'agent-1', requestedBy: 'user-a' });
	gaia.addAssist('req-other-agent', { docId: 'doc-1', agentUserId: 'agent-2', requestedBy: 'user-a' });
	gaia.addAssist('req-done', { docId: 'doc-1', agentUserId: 'agent-1', requestedBy: 'user-a', status: 'done' });
	gaia.addAssist('req-cancelled', { docId: 'doc-1', agentUserId: 'agent-1', requestedBy: 'user-a', status: 'cancelled' });
	const writer = await person(t, server, 'writer-a');
	writeBlock(writer, 'Hello', 'block0000001');

	const cases = [
		[hello({ token: undefined }), 'unauthenticated', 4401],
		[hello({ token: 'unknown' }), 'unauthenticated', 4401],
		[hello({ token: 'no-get-token' }), 'forbidden', 4403],
		[hello({ token: 'other-docs-token' }), 'forbidden', 4403],
		[hello({ docId: 'doc-missing' }), 'forbidden', 4403],
		[hello({ docId: 'doc-locked', requestId: 'req-locked' }), 'doc_locked', 4403],
		[hello({ requestId: 'req-missing' }), 'request_mismatch', 4403],
		[hello({ requestId: 'req-other-doc' }), 'request_mismatch', 4403],
		[hello({ requestId: 'req-other-agent' }), 'request_mismatch', 4403],
		[hello({ requestId: 'req-done' }), 'request_mismatch', 4403],
		[hello({ requestId: 'req-cancelled' }), 'request_mismatch', 4403],
		[hello({ protocolVersion: 2 }), 'protocol_version', 4409],
		[hello({ schemaVersion: 99 }), 'schema_version', 4409]
	];
	for (const [message, code, closeCode] of cases) {
		const { error, closed, frames } = await refusal(t, server, JSON.stringify(message));
		assert.equal(error?.code, code, `${JSON.stringify(message)} → ${code}`);
		assert.equal(closed.code, closeCode, `${code} closes ${closeCode}`);
		assert.equal(error.ref, undefined);
		assert.ok(!frames.some((frame) => frame.type === 'ready'));
	}
});

test('hello is refused with no_writer unless a person with write access is connected', async (t) => {
	const { server } = await setup(t);
	let result = await refusal(t, server, JSON.stringify(hello()));
	assert.equal(result.error.code, 'no_writer');
	assert.equal(result.closed.code, 4403);

	const reader = await person(t, server, 'reader');
	result = await refusal(t, server, JSON.stringify(hello()));
	assert.equal(result.error.code, 'no_writer');

	reader.leave();
	await person(t, server, 'writer-a');
	const session = await openSession(t, server);
	assert.equal(session.ready.type, 'ready');
});

test('a session opens with ready (checkpoint, actedFor, limits) and a snapshot of the doc', async (t) => {
	const { server, gaia, logger } = await setup(t, { agentLimits: { maxLeases: 3 } });
	const writer = await person(t, server, 'writer-a');
	writeBlock(writer, 'Contacts are kept', 'block0000001');
	writeBlock(writer, 'Second', 'block0000002');
	await waitFor(() => server.documents.get('doc:doc-1')?.getXmlFragment('default').length === 2);

	const session = await openSession(t, server);
	const { ready, snapshot } = session;
	assert.equal(ready.type, 'ready');
	assert.match(ready.sessionId, /^[0-9a-f-]{36}$/);
	assert.equal(ready.actedFor, 'user-a');
	assert.equal(ready.limits.maxLeases, 3);
	assert.equal(ready.limits.maxFrameBytes, 262144);
	assert.equal(ready.limits.maxStreamUpdatesPerSecond, 10);
	const checkpoint = gaia.versions.get(ready.checkpointVersionId);
	assert.equal(checkpoint.attributes.kind, 'checkpoint');
	assert.equal(checkpoint.attributes.requestId, 'req-1');
	// Written with a connected writer's token, not the agent's.
	const versionCreate = gaia.requests.find((request) => request.path === '/api/v1/docversion' && request.method === 'POST');
	assert.equal(versionCreate.headers.authorization, 'Bearer writer-a');

	assert.equal(snapshot.seq, 0);
	assert.equal(snapshot.schemaVersion, 2);
	assert.deepEqual(snapshot.blocks.map((block) => [block.blockId, block.text, block.parentId]), [
		['block0000001', 'Contacts are kept', null],
		['block0000002', 'Second', null]
	]);
	assert.match(snapshot.blocks[0].hash, /^[0-9a-f]{64}$/);
	assert.deepEqual(snapshot.blocks[0].node, { type: 'paragraph', attrs: { blockId: 'block0000001' }, content: [{ type: 'text', text: 'Contacts are kept' }] });
	assert.deepEqual(snapshot.suggestions, []);
	assert.deepEqual(snapshot.notes, []);
	assert.ok(logger.logs.every((line) => !line.includes('agent-token')));
});

test('an unchanged doc reuses its checkpoint; a changed one takes a new one', async (t) => {
	const { server, gaia } = await setup(t);
	const writer = await person(t, server, 'writer-a');
	writeBlock(writer, 'One', 'block0000001');
	const first = await openSession(t, server);
	const versionCreates = () => gaia.requests.filter((request) => request.path === '/api/v1/docversion' && request.method === 'POST').length;
	const created = versionCreates();
	const second = await openSession(t, server, { requestId: 'req-2' });
	assert.equal(second.ready.checkpointVersionId, first.ready.checkpointVersionId);
	assert.equal(versionCreates(), created);

	first.send({ type: 'stop', ref: 's', reason: 'done' });
	await first.closed;
	writeBlock(writer, 'Two', 'block0000002');
	await waitFor(() => server.documents.get('doc:doc-1').getXmlFragment('default').length === 2);
	const third = await openSession(t, server);
	assert.notEqual(third.ready.checkpointVersionId, first.ready.checkpointVersionId);
	assert.equal([...gaia.versions.values()].filter((row) => row.attributes.kind === 'checkpoint').length, 2);
});

test('a checkpoint that cannot be saved refuses the hello with checkpoint_failed and 4503', async (t) => {
	const { server, gaia } = await setup(t);
	await person(t, server, 'writer-a');
	gaia.failNextCreates(1);
	const { error, closed } = await refusal(t, server, JSON.stringify(hello()));
	assert.equal(error.code, 'checkpoint_failed');
	assert.equal(closed.code, 4503);
	// The slot was released: the same request may open a session now.
	const session = await openSession(t, server);
	assert.equal(session.ready.type, 'ready');
});

test('sessions are limited per doc and to one per request', async (t) => {
	const { server } = await setup(t, { agentLimits: { sessionsPerDoc: 1 } });
	await person(t, server, 'writer-a');
	await openSession(t, server);
	for (const requestId of ['req-1', 'req-2']) {
		const { error, closed } = await refusal(t, server, JSON.stringify(hello({ requestId })));
		assert.equal(error.code, 'too_many_sessions');
		assert.equal(closed.code, 4429);
	}
});

test('every message after ready is answered by exactly one ok or error with its ref', async (t) => {
	const { server } = await setup(t, { agentLimits: { maxFrameBytes: 2048 } });
	await person(t, server, 'writer-a');
	const session = await openSession(t, server);

	session.send({ type: 'unknown.type', ref: 'p1' });
	assert.deepEqual(await session.reply('p1'), { type: 'error', ref: 'p1', code: 'bad_message', message: 'Unknown message type' });
	session.send({ type: 'stop', ref: 'p1', reason: 'done' });
	await waitFor(() => session.frames.filter((frame) => frame.ref === 'p1').length === 2);
	assert.equal(session.frames.filter((frame) => frame.ref === 'p1')[1].code, 'bad_message');
	session.send({ type: 'stop', ref: 'x1', reason: 'later' });
	assert.equal((await session.reply('x1')).code, 'bad_message');
	session.send({ type: 'stop', reason: 'done' });
	session.send('not json');
	session.send({ type: 'hello', ref: 'h1' });
	assert.equal((await session.reply('h1')).code, 'bad_message');
	const unreferenced = session.frames.filter((frame) => frame.type === 'error' && frame.ref === undefined);
	assert.equal(unreferenced.length, 2);
	assert.equal(session.ws.readyState, WebSocket.OPEN);

	session.send({ type: 'stop', ref: 'big', reason: 'done', padding: 'x'.repeat(3000) });
	assert.equal((await session.closed).code, 1009);
	assert.equal(session.frames.at(-1).code, 'too_large');

	// Far over the limit, ws drops the frame before buffering it, and closes with 1009 too.
	const huge = await openSession(t, server, { requestId: 'req-2' });
	huge.send({ type: 'stop', ref: 'huge', reason: 'done', padding: 'x'.repeat(64 * 1024) });
	assert.equal((await huge.closed).code, 1009);
});

test('stop answers ok, sends stopped and closes with 1000, freeing the session', async (t) => {
	const { server } = await setup(t, { agentLimits: { sessionsPerDoc: 1 } });
	await person(t, server, 'writer-a');
	const session = await openSession(t, server);
	session.send({ type: 'stop', ref: 'x1', reason: 'cancelled' });
	const closed = await session.closed;
	const frames = session.frames.slice(2);
	assert.deepEqual(frames, [{ type: 'ok', ref: 'x1' }, { type: 'stopped', reason: 'cancelled' }]);
	assert.equal(closed.code, 1000);
	const again = await openSession(t, server);
	assert.equal(again.ready.type, 'ready');
});

test('closing the socket without stop ends the session as disconnected', async (t) => {
	const { server, logger } = await setup(t, { agentLimits: { sessionsPerDoc: 1 } });
	await person(t, server, 'writer-a');
	const session = await openSession(t, server);
	session.ws.close();
	await waitFor(() => logger.logs.some((line) => line.includes(`${session.ready.sessionId}`) && line.includes('ended (disconnected)')));
	const again = await openSession(t, server);
	assert.equal(again.ready.type, 'ready');
});

test('Gaia unreachable at hello refuses with internal and 1011', async (t) => {
	const { server, gaia } = await setup(t);
	gaia.outage(503);
	const { error, closed } = await refusal(t, server, JSON.stringify(hello()));
	assert.equal(error.code, 'internal');
	assert.equal(closed.code, 1011);
});

test('propose and note write to the doc people edit, answered with their ids, and the feed says self', async (t) => {
	const { server } = await setup(t);
	const writer = await person(t, server, 'writer-a');
	writeBlock(writer, 'Contacts are kept', 'block0000001');
	await waitFor(() => server.documents.get('doc:doc-1')?.getXmlFragment('default').length === 1);
	const session = await openSession(t, server);
	const [block] = session.snapshot.blocks;
	const readSet = [{ blockId: block.blockId, hash: block.hash }];

	session.send({
		type: 'propose', ref: 'p1', readSet, reason: 'Adds a line',
		changes: [{ op: 'insertBlocks', after: block.blockId, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'New' }] }] }]
	});
	const ok = await session.reply('p1');
	assert.equal(ok.type, 'ok', JSON.stringify(ok));
	assert.match(ok.suggestionIds[0], /^s_[0-9a-z]{12}$/);
	await waitFor(() => writer.document.getXmlFragment('default').length === 2);
	const proposed = writer.document.getXmlFragment('default').get(1);
	assert.equal(proposed.nodeName, 'proposedBlock');
	assert.equal(proposed.getAttribute('id'), ok.suggestionIds[0]);
	assert.equal(proposed.getAttribute('authorId'), 'agent-1');
	assert.equal(proposed.getAttribute('actedFor'), 'user-a');

	session.send({ type: 'note', ref: 'n1', readSet, blockId: block.blockId, text: 'Check this' });
	const noted = await session.reply('n1');
	assert.match(noted.noteId, /^n_[0-9a-z]{12}$/);
	await waitFor(() => writer.document.getMap('notes').has(noted.noteId));
	assert.equal(writer.document.getMap('notes').get(noted.noteId).get('state'), 'open');

	const changes = await session.next((frame) => frame.type === 'changes' && frame.suggestions.length > 0);
	assert.deepEqual(changes.origin, ['self']);
});

test('a stream writes into the doc people edit, coalesces fast updates, and stop removes it and ends its lease', async (t) => {
	const { server, gaia } = await setup(t, { agentLimits: { streamApplyMs: 200 } });
	const writer = await person(t, server, 'writer-a');
	writeBlock(writer, 'Contacts are kept', 'block0000001');
	await waitFor(() => server.documents.get('doc:doc-1')?.getXmlFragment('default').length === 1);
	const session = await openSession(t, server);
	const [block] = session.snapshot.blocks;
	const paragraph = (content) => ({ type: 'paragraph', content: [{ type: 'text', text: content }] });

	session.send({ type: 'stream.start', ref: 's1', streamId: 'w1', readSet: [{ blockId: block.blockId, hash: block.hash }], after: block.blockId });
	const started = await session.reply('s1');
	assert.equal(started.type, 'ok', JSON.stringify(started));
	session.send({ type: 'stream.update', ref: 'u1', streamId: 'w1', content: [paragraph('Na')] });
	session.send({ type: 'stream.update', ref: 'u2', streamId: 'w1', content: [paragraph('Name')] });
	session.send({ type: 'lease.release', ref: 'r1', leaseId: 'unknown' });
	assert.equal((await session.reply('r1')).code, 'not_found', 'a waiting update does not hold up later messages');
	assert.deepEqual(await session.reply('u1'), { type: 'ok', ref: 'u1', coalesced: true });
	assert.deepEqual(await session.reply('u2'), { type: 'ok', ref: 'u2' });
	await waitFor(() => writer.document.getXmlFragment('default').get(1)?.get(0)?.toString().includes('Name'));
	assert.equal(writer.document.getXmlFragment('default').get(1).getAttribute('streaming'), true);

	session.send({ type: 'stop', ref: 'x1', reason: 'done' });
	await session.closed;
	const tail = session.frames.slice(session.frames.findIndex((frame) => frame.ref === 'x1'));
	assert.deepEqual(tail.map((frame) => frame.type), ['ok', 'lease.ended', 'suggestion', 'stopped']);
	assert.deepEqual(tail[1], { type: 'lease.ended', leaseId: started.leaseId, reason: 'stopped' });
	assert.deepEqual(tail[2], { type: 'suggestion', id: started.suggestionIds[0], state: 'expired', by: null });
	await waitFor(() => writer.document.getXmlFragment('default').length === 1);
	await waitFor(() => gaia.decisions().length === 1);
	assert.deepEqual(gaia.decisions()[0], {
		id: 'decision-1',
		createdBy: 'writer-a',
		attributes: {
			reason: null, docassistId: 'req-1', docId: 'doc-1', projectId: 'project-1', suggestionId: started.suggestionIds[0], outcome: 'expired'
		}
	});
});

function notifyAccess(server, docId, reason) {
	return fetch(`http://127.0.0.1:${server.address.port}/internal/docs/${docId}/access`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Collab-Secret': SECRET },
		body: JSON.stringify({ reason })
	});
}

/** Starts a stream after the first block of the snapshot; resolves with the reply of `stream.start`. */
async function startStream(session, ref = 's1', streamId = 'w1') {
	const [block] = session.snapshot.blocks;
	session.send({ type: 'stream.start', ref, streamId, readSet: [{ blockId: block.blockId, hash: block.hash }], after: block.blockId });
	return session.reply(ref);
}

async function withBlock(t, server) {
	const writer = await person(t, server, 'writer-a');
	writeBlock(writer, 'Contacts are kept', 'block0000001');
	await waitFor(() => server.documents.get('doc:doc-1')?.getXmlFragment('default').length === 1);
	return writer;
}

test('a session ends when Gaia refuses its token, the doc locks, it is deleted or its request closes', async (t) => {
	const cases = [
		{ stop: 'access_lost', code: 4403, reason: 'access', change: (gaia) => gaia.removeUser('agent-token') },
		{ stop: 'locked', code: 4403, reason: 'locked', change: (gaia) => gaia.lockDoc('doc-1', true) },
		{ stop: 'request_closed', code: 4403, reason: 'access', change: (gaia) => { gaia.assists.get('req-1').status = 'done'; } },
		{ stop: 'deleted', code: 1000, reason: 'deleted', change: (gaia) => gaia.deleteDoc('doc-1') }
	];
	for (const { stop, code, reason, change } of cases) {
		const { server, gaia } = await setup(t);
		await person(t, server, 'writer-a');
		const session = await openSession(t, server);
		change(gaia);
		assert.equal((await notifyAccess(server, 'doc-1', reason)).status, 202);
		const closed = await session.closed;
		assert.equal(closed.code, code, stop);
		assert.deepEqual(session.frames.at(-1), { type: 'stopped', reason: stop });
	}
});

test('a re-check that finds the access intact keeps the session', async (t) => {
	const { server } = await setup(t);
	await person(t, server, 'writer-a');
	const session = await openSession(t, server);
	await notifyAccess(server, 'doc-1', 'unlocked');
	await new Promise((resolve) => setTimeout(resolve, 200));
	session.send({ type: 'lease.release', ref: 'r1', leaseId: 'unknown' });
	assert.equal((await session.reply('r1')).code, 'not_found');
});

test('a re-check that cannot reach Gaia ends the session only for locked and access', async (t) => {
	const { server, gaia } = await setup(t);
	await person(t, server, 'writer-a');
	const session = await openSession(t, server);
	gaia.outage(503);
	await notifyAccess(server, 'doc-1', 'unlocked');
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(session.ws.readyState, WebSocket.OPEN);
	await notifyAccess(server, 'doc-1', 'locked');
	await session.closed;
	assert.deepEqual(session.frames.at(-1), { type: 'stopped', reason: 'locked' });
});

test('when the last writer leaves, streams end with no_writer and the session is read-only until a writer returns', async (t) => {
	const { server } = await setup(t);
	const writer = await withBlock(t, server);
	// A reader keeps the doc loaded; with no one connected it unloads and the session ends (`unloaded`).
	await person(t, server, 'reader');
	const session = await openSession(t, server);
	const started = await startStream(session);
	assert.equal(started.type, 'ok', JSON.stringify(started));
	const [block] = session.snapshot.blocks;
	const readSet = [{ blockId: block.blockId, hash: block.hash }];
	const paragraph = { type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] };

	writer.leave();
	const ended = await session.next((frame) => frame.type === 'lease.ended');
	assert.deepEqual(ended, { type: 'lease.ended', leaseId: started.leaseId, reason: 'no_writer' });
	assert.equal(session.ws.readyState, WebSocket.OPEN);

	session.send({ type: 'propose', ref: 'p1', reason: 'x', readSet, changes: [{ op: 'insertBlocks', after: block.blockId, content: [paragraph] }] });
	assert.equal((await session.reply('p1')).code, 'no_writer');
	assert.equal((await startStream(session, 's2', 'w2')).code, 'no_writer');
	session.send({ type: 'note', ref: 'n1', blockId: block.blockId, readSet, text: 'Check' });
	assert.equal((await session.reply('n1')).code, 'no_writer');
	session.send({ type: 'stream.update', ref: 'u1', streamId: 'w1', content: [paragraph] });
	assert.equal((await session.reply('u1')).code, 'not_found');

	await person(t, server, 'writer-a');
	const after = await startStream(session, 's3', 'w3');
	assert.notEqual(after.code, 'no_writer', 'a returning writer ends the read-only mode');
});

test('messages over the rate are answered rate_limited with retryAfterMs, and the ref stays usable', async (t) => {
	const { server } = await setup(t, { agentLimits: { messagesPerSecond: 2 } });
	await person(t, server, 'writer-a');
	const session = await openSession(t, server);
	for (const ref of ['a', 'b', 'c']) {
		session.send({ type: 'lease.release', ref, leaseId: 'unknown' });
	}
	const limited = await session.reply('c');
	assert.equal(limited.code, 'rate_limited');
	assert.ok(limited.details.retryAfterMs >= 1 && limited.details.retryAfterMs <= 1000);
	assert.equal((await session.reply('a')).code, 'not_found');
	await new Promise((resolve) => setTimeout(resolve, limited.details.retryAfterMs + 50));
	session.send({ type: 'lease.release', ref: 'c', leaseId: 'unknown' });
	assert.equal((await session.next((frame) => frame.ref === 'c' && frame.code === 'not_found')).code, 'not_found');
});

test('a frame over maxFrameBytes closes the session with 1009', async (t) => {
	const { server } = await setup(t, { agentLimits: { maxFrameBytes: 2048 } });
	await person(t, server, 'writer-a');
	const session = await openSession(t, server);
	session.send({ type: 'lease.release', ref: 'big', leaseId: 'x'.repeat(3000) });
	assert.equal((await session.closed).code, 1009);
});

const textBlock = (content) => ({ type: 'paragraph', content: [{ type: 'text', text: content }] });

/** The person leaves, the doc unloads, and the person comes back to a newly loaded doc. */
async function unloadAndReconnect(t, server, writer) {
	const unloaded = server.documents.get('doc:doc-1');
	writer.leave();
	await waitFor(() => !server.documents.has('doc:doc-1'));
	const back = await person(t, server, 'writer-a');
	assert.notEqual(server.documents.get('doc:doc-1'), unloaded, 'the reconnect loads a new document');
	return back;
}

test('a session ends with unloaded when its doc unloads, with its streams and leases', { timeout: 10000 }, async (t) => {
	const { server } = await setup(t);
	const writer = await withBlock(t, server);
	const session = await openSession(t, server);
	const started = await startStream(session);
	assert.equal(started.type, 'ok', JSON.stringify(started));

	await unloadAndReconnect(t, server, writer);
	const closed = await session.closed;
	assert.equal(closed.code, 1000);
	assert.deepEqual(session.frames.at(-1), { type: 'stopped', reason: 'unloaded' });
	assert.ok(session.frames.some((frame) => frame.type === 'lease.ended' && frame.leaseId === started.leaseId));
});

test('after its doc unloads, a session cannot write to the old document or save it to Gaia', { timeout: 10000 }, async (t) => {
	const { server, gaia } = await setup(t);
	const writer = await withBlock(t, server);
	const session = await openSession(t, server);
	const [block] = session.snapshot.blocks;

	const back = await unloadAndReconnect(t, server, writer);
	const writes = gaia.writes().length;
	if (session.ws.readyState === WebSocket.OPEN) {
		session.send({
			type: 'propose', ref: 'p1', reason: 'x', readSet: [{ blockId: block.blockId, hash: block.hash }],
			changes: [{ op: 'insertBlocks', after: block.blockId, content: [textBlock('Late')] }]
		});
	}
	assert.equal((await session.closed).code, 1000);
	assert.ok(session.frames.some((frame) => frame.type === 'stopped' && frame.reason === 'unloaded'));
	// Long enough for a render the late write could have scheduled to go idle and save.
	await new Promise((resolve) => setTimeout(resolve, 700));
	assert.equal(gaia.writes().length, writes, 'nothing is saved to Gaia from the old document');
	assert.equal(back.document.getXmlFragment('default').length, 1);
	assert.equal(server.documents.get('doc:doc-1').getXmlFragment('default').length, 1);
});

test('a new session on the reloaded doc writes live to the reconnected person', { timeout: 10000 }, async (t) => {
	const { server } = await setup(t);
	const writer = await withBlock(t, server);
	const first = await openSession(t, server);
	const back = await unloadAndReconnect(t, server, writer);
	await first.closed;

	const session = await openSession(t, server, { requestId: 'req-2' });
	assert.equal(session.ready.type, 'ready', JSON.stringify(session.ready));
	const [block] = session.snapshot.blocks;
	session.send({
		type: 'propose', ref: 'p1', reason: 'x', readSet: [{ blockId: block.blockId, hash: block.hash }],
		changes: [{ op: 'insertBlocks', after: block.blockId, content: [textBlock('Fields')] }]
	});
	assert.equal((await session.reply('p1')).type, 'ok');
	await waitFor(() => back.document.getXmlFragment('default').length === 2);
});
