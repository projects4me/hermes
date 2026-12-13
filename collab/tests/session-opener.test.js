const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');

const { SessionOpener } = require('../src/intents/session-opener');
const { SessionRegistry } = require('../src/intents/session-registry');

const HELLO = { protocolVersion: 1, schemaVersion: 2 };
const IDENTITY = { docId: 'doc-1', requestId: 'req-1', userId: 'agent-1', actedFor: 'user-a' };

/** An opener on one loaded doc; `onCheckpoint` runs while the checkpoint is taken. */
function opener(onCheckpoint = () => {}, writer = { connected: true }) {
	const documents = new Map([['doc:doc-1', new Y.Doc()]]);
	const registry = new SessionRegistry({ sessionsPerDoc: 3 });
	const sessionOpener = new SessionOpener({
		checkHello: async () => IDENTITY,
		registry,
		findDocument: (documentName) => documents.get(documentName),
		hasConnectedWriter: () => writer.connected,
		versions: {
			checkpoint: async () => {
				onCheckpoint(documents);
				return 'version-1';
			}
		},
		logger: { error() {}, info() {} }
	});
	return { sessionOpener, documents, registry };
}

test('a session opens on the document loaded when its checkpoint is taken', async () => {
	const { sessionOpener, documents } = opener();
	const opened = await sessionOpener.open(HELLO);
	assert.equal(opened.document, documents.get('doc:doc-1'));
	assert.equal(opened.checkpointVersionId, 'version-1');
});

test('a doc that unloads during the checkpoint refuses the hello with no_writer and frees the slot', async () => {
	for (const unload of [(documents) => documents.delete('doc:doc-1'), (documents) => documents.set('doc:doc-1', new Y.Doc())]) {
		const { sessionOpener, registry } = opener(unload);
		await assert.rejects(sessionOpener.open(HELLO), (error) => error.code === 'no_writer');
		assert.equal(registry.sessionsOf('doc:doc-1').length, 0);
	}
});

test('a hello whose last writer leaves during the checkpoint is refused with no_writer and frees the slot', async () => {
	const writer = { connected: true };
	const { sessionOpener, registry } = opener(() => { writer.connected = false; }, writer);
	await assert.rejects(sessionOpener.open(HELLO), (error) => error.code === 'no_writer');
	assert.equal(registry.sessionsOf('doc:doc-1').length, 0);
});
