const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const { SCHEMA_VERSION, readSchemaVersion } = require('deltos');
const { openSnapshot } = require('../src/version-snapshot');
const { restoreFragment, RESTORE_ORIGIN } = require('../src/fragment-restore');

function paragraph(content, blockId) {
	const element = new Y.XmlElement('paragraph');
	if (blockId) {
		element.setAttribute('blockId', blockId);
	}
	const xmlText = new Y.XmlText();
	xmlText.insert(0, content);
	element.insert(0, [xmlText]);
	return element;
}

function encode(ydoc) {
	return Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString('base64');
}

test('a version 0 snapshot is migrated on its own doc; a newer one is refused', () => {
	const old = new Y.Doc();
	old.getXmlFragment('default').insert(0, [paragraph('no block id')]);
	const opened = openSnapshot(encode(old));
	assert.equal(opened.status, 'migrated');
	assert.equal(readSchemaVersion(opened.ydoc), SCHEMA_VERSION);
	assert.ok(opened.ydoc.getXmlFragment('default').get(0).getAttribute('blockId'));
	opened.ydoc.destroy();

	const newer = new Y.Doc();
	newer.getMap('meta').set('schemaVersion', SCHEMA_VERSION + 1);
	assert.deepEqual(openSnapshot(encode(newer)), { status: 'too_new', ydoc: null });
});

test('a restore is one transaction with origin restore that keeps unchanged items and other shared types', () => {
	const live = new Y.Doc();
	live.getXmlFragment('default').insert(0, [paragraph('same', 'b1'), paragraph('edited', 'b2')]);
	live.getMap('meta').set('title', 'live');
	const version = new Y.Doc();
	version.getXmlFragment('default').insert(0, [paragraph('same', 'b1'), paragraph('original', 'b2')]);
	version.getMap('meta').set('title', 'version');
	const kept = live.getXmlFragment('default').get(0);

	const origins = [];
	live.on('update', (update, origin) => origins.push(origin));
	restoreFragment(live, version);

	assert.deepEqual(origins, [RESTORE_ORIGIN]);
	assert.equal(live.getXmlFragment('default').get(0), kept);
	assert.equal(live.getXmlFragment('default').toString(), version.getXmlFragment('default').toString());
	assert.equal(live.getMap('meta').get('title'), 'live');
});
