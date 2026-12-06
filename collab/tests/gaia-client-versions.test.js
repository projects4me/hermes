const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createGaiaClient, GaiaError } = require('../src/gaia-client');
const { startStubGaia, WRITER } = require('./support/stub-gaia');

let stub;
let client;

before(async () => {
	stub = await startStubGaia();
	client = createGaiaClient({ gaiaUrl: stub.url });
	stub.addUser('tok', { id: 'u1', permissions: WRITER });
	stub.addDoc('d1', {});
	stub.addDoc('locked', { locked: true });
});
after(() => stub.close());

function makeState(docId = 'd1', state = 'c3RhdGU=', token = 'tok') {
	return client.createVersionState(token, { docId, projectId: 'project-1', state, byteSize: 5 });
}

test('creates a state and an auto version, and reads it back with the state', async () => {
	const stateId = await makeState();
	const id = await client.createVersion('tok', { docId: 'd1', projectId: 'project-1', stateId, kind: 'auto', schemaVersion: 1 });
	const version = await client.getVersion('tok', id);
	assert.deepEqual(version, { id, docId: 'd1', kind: 'auto', schemaVersion: 1, state: 'c3RhdGU=' });
	assert.equal(stub.versions.get(id).attributes.byteSize, 5);
	assert.equal(stub.requests.at(-1).query.get('include'), 'state');
});

test('named and restore kind rules', async () => {
	const named = await makeState();
	const base = { docId: 'd1', projectId: 'project-1', stateId: named, schemaVersion: 1 };
	await assert.rejects(client.createVersion('tok', { ...base, kind: 'named' }), (e) => e instanceof GaiaError && e.status === 422);
	await assert.rejects(client.createVersion('tok', { ...base, kind: 'named', name: 'x'.repeat(201) }), (e) => e.status === 422);
	const id = await client.createVersion('tok', { ...base, kind: 'named', name: 'v1' });
	const other = await makeState();
	await assert.rejects(
		client.createVersion('tok', { ...base, stateId: other, kind: 'auto', restoredFromId: id }),
		(e) => e.status === 422
	);
	assert.ok(await client.createVersion('tok', { ...base, stateId: other, kind: 'restore', restoredFromId: id }));
});

test('a state backs one version and must belong to the same doc', async () => {
	stub.addDoc('d2', {});
	const stateId = await makeState();
	const base = { projectId: 'project-1', stateId, kind: 'auto', schemaVersion: 1 };
	await assert.rejects(client.createVersion('tok', { ...base, docId: 'd2' }), (e) => e.status === 422);
	await client.createVersion('tok', { ...base, docId: 'd1' });
	await assert.rejects(client.createVersion('tok', { ...base, docId: 'd1' }), (e) => e.status === 422);
});

test('getVersion answers null on 404', async () => {
	assert.equal(await client.getVersion('tok', 'nope'), null);
});

test('401 and 403 stay GaiaErrors with the status', async () => {
	await assert.rejects(client.getVersion('bad', 'x'), (e) => e instanceof GaiaError && e.status === 401);
	stub.addUser('ro', { id: 'u2', permissions: {} });
	stub.refuseWrites('ro', 403);
	stub.refuseReads('ro', 403);
	await assert.rejects(makeState('d1', 's', 'ro'), (e) => e.status === 403);
	await assert.rejects(client.getVersion('ro', 'x'), (e) => e.status === 403);
});

test('refuses creates while the doc is locked and for unknown docs', async () => {
	await assert.rejects(makeState('locked'), (e) => e.status === 422);
	await assert.rejects(makeState('missing'), (e) => e.status === 422);
});

test('failNextCreates fails the next N creates, then recovers', async () => {
	stub.failNextCreates(2);
	await assert.rejects(makeState(), (e) => e.status === 500);
	await assert.rejects(makeState(), (e) => e.status === 500);
	assert.ok(await makeState());
});

test('a user without access to the doc gets null for its version', async () => {
	const stateId = await makeState();
	const id = await client.createVersion('tok', { docId: 'd1', projectId: 'project-1', stateId, kind: 'auto', schemaVersion: 1 });
	stub.addUser('other', { id: 'u3', permissions: WRITER, docIds: ['d2'] });
	assert.equal(await client.getVersion('other', id), null);
});

test('createVersion leaves out name and restoredFromId when undefined', async () => {
	const stateId = await makeState();
	await client.createVersion('tok', { docId: 'd1', projectId: 'project-1', stateId, kind: 'auto', schemaVersion: 1 });
	const attributes = stub.requests.at(-1).body.data.attributes;
	assert.ok(!('name' in attributes) && !('restoredFromId' in attributes));
});

test('createVersionState and createVersion keep the 401 status', async () => {
	await assert.rejects(makeState('d1', 's', 'bad'), (e) => e.status === 401);
	await assert.rejects(
		client.createVersion('bad', { docId: 'd1', projectId: 'project-1', stateId: '1', kind: 'auto', schemaVersion: 1 }),
		(e) => e.status === 401
	);
});

test('malformed 2xx answers throw instead of returning partial data', async () => {
	let answer;
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify(answer));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const bare = createGaiaClient({ gaiaUrl: `http://127.0.0.1:${server.address().port}` });
	try {
		const attributes = { docId: 'd1', kind: 'auto', schemaVersion: 1, stateId: '7' };
		const state = { type: 'docversionstate', id: '7', attributes: { state: 'abc' } };
		answer = {};
		await assert.rejects(bare.createVersionState('t', { docId: 'd1' }), (e) => e instanceof GaiaError);
		await assert.rejects(bare.getVersion('t', '1'), (e) => e instanceof GaiaError);
		answer = { data: { id: '1', attributes } };
		await assert.rejects(bare.getVersion('t', '1'), (e) => e instanceof GaiaError);
		answer = { data: { id: '1', attributes }, included: [{ ...state, id: '8' }] };
		await assert.rejects(bare.getVersion('t', '1'), (e) => e instanceof GaiaError);
		answer = { data: { id: '1', attributes: { ...attributes, docId: undefined } }, included: [state] };
		await assert.rejects(bare.getVersion('t', '1'), (e) => e instanceof GaiaError);
		answer = { data: { id: '1', attributes }, included: [state] };
		assert.equal((await bare.getVersion('t', '1')).state, 'abc');
	} finally {
		server.close();
	}
});

test('a timeout is a GaiaError', async () => {
	const server = http.createServer(() => {});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const slow = createGaiaClient({ gaiaUrl: `http://127.0.0.1:${server.address().port}`, timeoutMs: 50 });
	try {
		await assert.rejects(slow.getVersion('t', '1'), (e) => e instanceof GaiaError);
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

test('errors never carry the token or the state', async () => {
	stub.failNextCreates(1);
	await assert.rejects(makeState('d1', 'SECRETSTATE'), (e) => !e.message.includes('tok') && !e.message.includes('SECRETSTATE'));
});

test('records a suggestion decision once and adds a rejection reason by the person who decided', async () => {
	stub.addUser('tok-2', { id: 'u2', permissions: WRITER });
	const attributes = { docassistId: 'req-1', docId: 'd1', projectId: 'project-1', suggestionId: 's_1', outcome: 'rejected' };
	const id = await client.createDecision('tok', attributes);
	assert.equal(stub.requests.at(-1).body.data.type, 'docassistdecision');
	await assert.rejects(client.createDecision('tok', attributes), (e) => e instanceof GaiaError && e.status === 422);
	await assert.rejects(client.addDecisionReason('tok-2', id, 'Too long'), (e) => e.status === 422);
	await client.addDecisionReason('tok', id, 'Too long');
	assert.equal(stub.decisions().find((row) => row.id === id).attributes.reason, 'Too long');
});
