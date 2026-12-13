const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const WebSocket = require('ws');

// The browser provider expects a global Web Crypto, which Node 18 does not have.
globalThis.crypto ??= require('node:crypto').webcrypto;

const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');
const { createCollabServer } = require('../src/collab-server');
const { startStubGaia, WRITER } = require('./support/stub-gaia');

const SECRET = 'test-secret';
const FAST = { debounceMs: 50, maxDebounceMs: 200, renderIdleMs: 300, connectionTimeoutMs: 1000, finalSaveRetryMs: [100, 100] };
const SERVICE = { 'doc.get': 1 };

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
	gaia.addDoc('doc-mine', { aiMode: 'mine' });
	gaia.addDoc('doc-everywhere', { aiMode: 'everywhere' });
	gaia.addDoc('doc-asked', { aiMode: 'asked' });
	gaia.addDoc('doc-off', { aiMode: 'off' });
	gaia.addUser('writer-a', { id: 'user-a', permissions: WRITER });
	gaia.addUser('ares-token', { id: 'ares', permissions: SERVICE });
	gaia.addUser('other-docs-token', { id: 'ares-2', permissions: SERVICE, docIds: ['doc-asked'] });
	const logger = silentLogger();
	const server = createCollabServer({
		gaiaUrl: gaia.url, port: 0, secret: SECRET, timings: FAST, agentLimits: { activityIntervalMs: 200, ...agentLimits }, logger
	});
	await server.listen(0);
	cleanups(t).push(() => server.destroy());
	return { gaia, server, logger };
}

/** Connects a person to a doc and resolves once synced. */
function person(t, server, token, name) {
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
		cleanups(t).push(() => {
			provider.destroy();
			socket.destroy();
		});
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

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens a socket on /intents and sends a watch; resolves with the client once the first frame arrived. */
async function openWatch(t, server, overrides = {}) {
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
	client.activity = () => frames.filter((frame) => frame.type === 'activity');
	cleanups(t).push(() => ws.terminate());
	await new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('error', reject);
	});
	client.send({ type: 'watch', protocolVersion: 1, token: 'ares-token', ...overrides });
	client.first = await client.next(() => true);
	return client;
}

function notifyAccess(server, docId, reason) {
	return fetch(`http://127.0.0.1:${server.address.port}/internal/docs/${docId}/access`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Collab-Secret': SECRET },
		body: JSON.stringify({ reason })
	});
}

/** Waits until the watch has read a loaded doc (one Gaia read of it with the watch's token). */
function docRead(gaia, docId, count = 1) {
	return waitFor(() => gaia.requests.filter((request) => request.path === `/api/v1/doc/${docId}`
		&& request.headers.authorization === 'Bearer ares-token').length >= count);
}

test('a watch is acknowledged with its id and the activity interval', async (t) => {
	const { server } = await setup(t);
	const watch = await openWatch(t, server);
	assert.equal(watch.first.type, 'watching');
	assert.match(watch.first.watchId, /^w_[0-9a-f]{18}$/);
	assert.equal(watch.first.activityIntervalMs, 200);
});

test('a person edit on a doc in mine or everywhere mode pings the watch', async (t) => {
	const { server, gaia } = await setup(t);
	const watch = await openWatch(t, server);
	for (const docId of ['doc-mine', 'doc-everywhere']) {
		const writer = await person(t, server, 'writer-a', `doc:${docId}`);
		await docRead(gaia, docId);
		writeBlock(writer, 'Contacts are', `b-${docId}`);
		const ping = await watch.next((frame) => frame.type === 'activity' && frame.docId === docId);
		assert.equal(ping.projectId, 'project-1');
		assert.equal(ping.aiMode, docId === 'doc-mine' ? 'mine' : 'everywhere');
		assert.deepEqual(ping.by, ['user-a']);
		assert.ok(!Number.isNaN(Date.parse(ping.at)));
	}
});

test('a watch opened after a doc loaded reads it and pings for it', async (t) => {
	const { server, gaia } = await setup(t);
	const writer = await person(t, server, 'writer-a', 'doc:doc-mine');
	const watch = await openWatch(t, server);
	await docRead(gaia, 'doc-mine');
	await pause(50);
	writeBlock(writer, 'Late', 'b1');
	const ping = await watch.next((frame) => frame.type === 'activity');
	assert.equal(ping.docId, 'doc-mine');
});

test('no ping for docs in asked or off mode, or that the watch token may not read', async (t) => {
	const { server, gaia } = await setup(t);
	const watch = await openWatch(t, server);
	const blind = await openWatch(t, server, { token: 'other-docs-token' });
	assert.equal(blind.first.type, 'watching');
	for (const docId of ['doc-asked', 'doc-off']) {
		const writer = await person(t, server, 'writer-a', `doc:${docId}`);
		await docRead(gaia, docId);
		writeBlock(writer, 'Quiet', 'b1');
	}
	const writer = await person(t, server, 'writer-a', 'doc:doc-mine');
	await docRead(gaia, 'doc-mine');
	await waitFor(() => gaia.requests.some((request) => request.path === '/api/v1/doc/doc-mine'
		&& request.headers.authorization === 'Bearer other-docs-token'));
	writeBlock(writer, 'Loud', 'b1');
	await watch.next((frame) => frame.type === 'activity');
	await pause(300);
	assert.deepEqual(watch.activity().map((frame) => frame.docId), ['doc-mine']);
	assert.deepEqual(blind.activity(), []);
});

test('pings for one doc are coalesced to one per interval', async (t) => {
	const { server, gaia } = await setup(t, { agentLimits: { activityIntervalMs: 1000 } });
	const watch = await openWatch(t, server);
	const writer = await person(t, server, 'writer-a', 'doc:doc-mine');
	await docRead(gaia, 'doc-mine');
	writeBlock(writer, 'One', 'b1');
	await watch.next((frame) => frame.type === 'activity');
	for (let index = 2; index <= 5; index++) {
		writeBlock(writer, `Edit ${index}`, `b${index}`);
		await pause(50);
	}
	await pause(400);
	assert.equal(watch.activity().length, 1);
	await waitFor(() => watch.activity().length === 2);
	await pause(300);
	assert.equal(watch.activity().length, 2);
});

test('an access re-check reads the mode again', async (t) => {
	const { server, gaia } = await setup(t);
	const watch = await openWatch(t, server);
	const writer = await person(t, server, 'writer-a', 'doc:doc-asked');
	await docRead(gaia, 'doc-asked');
	gaia.addDoc('doc-asked', { aiMode: 'everywhere' });
	assert.equal((await notifyAccess(server, 'doc-asked', 'access')).status, 202);
	await docRead(gaia, 'doc-asked', 2);
	await pause(50);
	writeBlock(writer, 'Now', 'b1');
	const ping = await watch.next((frame) => frame.type === 'activity');
	assert.equal(ping.aiMode, 'everywhere');

	gaia.addDoc('doc-asked', { aiMode: 'off' });
	await notifyAccess(server, 'doc-asked', 'access');
	await docRead(gaia, 'doc-asked', 3);
	await pause(300);
	writeBlock(writer, 'Off now', 'b2');
	await pause(400);
	assert.equal(watch.activity().length, 1);
});

test('a watch accepts no writes and stays open', async (t) => {
	const { server } = await setup(t);
	const watch = await openWatch(t, server);
	watch.send({ type: 'propose', ref: 'p1', readSet: [], changes: [] });
	const reply = await watch.next((frame) => frame.ref === 'p1');
	assert.equal(reply.type, 'error');
	assert.equal(reply.code, 'forbidden');
	watch.send({ type: 'hello', ref: 'h1' });
	assert.equal((await watch.next((frame) => frame.ref === 'h1')).code, 'forbidden');
	assert.equal(watch.ws.readyState, WebSocket.OPEN);
});

test('a watch is refused for a token Gaia refuses, another version, or over the limit', async (t) => {
	const { server } = await setup(t, { agentLimits: { watchSessions: 1 } });
	const refused = await openWatch(t, server, { token: 'unknown-token' });
	assert.equal(refused.first.code, 'unauthenticated');
	assert.equal((await refused.closed).code, 4401);

	const missing = await openWatch(t, server, { token: undefined });
	assert.equal(missing.first.code, 'unauthenticated');

	const version = await openWatch(t, server, { protocolVersion: 2 });
	assert.equal(version.first.code, 'protocol_version');
	assert.equal((await version.closed).code, 4409);

	const first = await openWatch(t, server);
	assert.equal(first.first.type, 'watching');
	const second = await openWatch(t, server);
	assert.equal(second.first.code, 'too_many_sessions');
	assert.equal((await second.closed).code, 4429);

	first.ws.close();
	await first.closed;
	await pause(50);
	const third = await openWatch(t, server);
	assert.equal(third.first.type, 'watching');
});

test('a watch gets stopped and close 1001 when the server stops', async (t) => {
	const { server } = await setup(t);
	const watch = await openWatch(t, server);
	await server.destroy();
	const closed = await watch.closed;
	assert.equal(closed.code, 1001);
	assert.deepEqual(watch.frames.at(-1), { type: 'stopped', reason: 'disconnected' });
});
