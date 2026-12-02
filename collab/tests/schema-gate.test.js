const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const { SchemaGate } = require('../src/schema-gate');

const DOC = 'doc:doc-1';

function silentLogger() {
	const lines = [];
	return { lines, error: (message) => lines.push(message), log: (message) => lines.push(message) };
}

function state(blockIds, schemaVersion) {
	const ydoc = new Y.Doc();
	ydoc.getXmlFragment('default').insert(0, blockIds.map((blockId) => {
		const paragraph = new Y.XmlElement('paragraph');
		if (blockId !== undefined) {
			paragraph.setAttribute('blockId', blockId);
		}
		return paragraph;
	}));
	if (schemaVersion !== undefined) {
		ydoc.getMap('meta').set('schemaVersion', schemaVersion);
	}
	return Y.encodeStateAsUpdate(ydoc);
}

function blockIds(ydoc) {
	return ydoc.getXmlFragment('default').toArray().map((block) => block.getAttribute('blockId'));
}

test('a version 0 state is migrated into the document in one update and left to save once', () => {
	const gate = new SchemaGate({ logger: silentLogger() });
	const document = new Y.Doc();
	let updates = 0;
	document.on('update', () => {
		updates += 1;
	});

	assert.equal(gate.load(DOC, document, state(['aaaaaaaaaaaa', 'aaaaaaaaaaaa', undefined])), 'migrated');

	assert.equal(updates, 1);
	const ids = blockIds(document);
	assert.equal(new Set(ids).size, 3);
	assert.equal(ids[0], 'aaaaaaaaaaaa');
	assert.equal(document.getMap('meta').get('schemaVersion'), 1);
	assert.equal(gate.isRefused(DOC), false);
	assert.equal(gate.takeUnsaved(DOC), true);
	assert.equal(gate.takeUnsaved(DOC), false);
});

test('a current state loads unchanged and needs no save', () => {
	const gate = new SchemaGate({ logger: silentLogger() });
	const document = new Y.Doc();

	assert.equal(gate.load(DOC, document, state(['aaaaaaaaaaaa', 'bbbbbbbbbbbb'], 1)), 'current');

	assert.deepEqual(blockIds(document), ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
	assert.equal(gate.takeUnsaved(DOC), false);
});

test('a newer state is refused and nothing of it reaches the document', () => {
	const logger = silentLogger();
	const gate = new SchemaGate({ logger });
	const document = new Y.Doc();

	assert.equal(gate.load(DOC, document, state(['aaaaaaaaaaaa'], 2)), 'too_new');

	assert.equal(document.getXmlFragment('default').length, 0);
	assert.equal(document.getMap('meta').size, 0);
	assert.equal(gate.isRefused(DOC), true);
	assert.equal(gate.takeUnsaved(DOC), false);
	assert.deepEqual(logger.lines, ['collab: doc:doc-1 refused, schema version 2 is newer than 1']);

	gate.forget(DOC);
	assert.equal(gate.isRefused(DOC), false);
});

test('a doc with nothing stored loads empty and is not migrated', () => {
	const gate = new SchemaGate({ logger: silentLogger() });
	const document = new Y.Doc();

	assert.equal(gate.load(DOC, document, null), 'current');

	assert.equal(document.getMap('meta').size, 0);
	assert.equal(gate.takeUnsaved(DOC), false);
});

test('an invalid stored version is an error, not a load', () => {
	const logger = silentLogger();
	const gate = new SchemaGate({ logger });
	const document = new Y.Doc();

	assert.throws(() => gate.load(DOC, document, state([], 'one')), /invalid meta\.schemaVersion/);
	assert.equal(gate.isRefused(DOC), false);
	assert.equal(document.getMap('meta').size, 0);
	assert.deepEqual(logger.lines, ['collab: doc:doc-1 not loaded (invalid stored state or schema version)']);
});

test('a migration whose save failed is handed out again', () => {
	const gate = new SchemaGate({ logger: silentLogger() });

	gate.load(DOC, new Y.Doc(), state([{ id: 'a' }, { id: 'a' }], 0));
	assert.equal(gate.takeUnsaved(DOC), true);
	gate.keepUnsaved(DOC);

	assert.equal(gate.takeUnsaved(DOC), true);
	assert.equal(gate.takeUnsaved(DOC), false);
});
