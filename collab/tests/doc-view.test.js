const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const { docView, acceptedView, blockHash } = require('../src/intents/doc-view');

function paragraph(blockId, parts) {
	const element = new Y.XmlElement('paragraph');
	if (blockId !== null) {
		element.setAttribute('blockId', blockId);
	}
	const text = new Y.XmlText();
	let offset = 0;
	for (const [content, attributes] of parts) {
		text.insert(offset, content, attributes ?? {});
		offset += content.length;
	}
	element.insert(0, [text]);
	return element;
}

function docWith(build) {
	const ydoc = new Y.Doc();
	ydoc.transact(() => build(ydoc.getXmlFragment('default')));
	return ydoc;
}

const SUGGESTION = { id: 's_1', source: 'agent', authorId: 'agent-1', requestId: 'req-1' };

test('the accepted view drops suggested insertions and keeps suggested deletions, without block ids', () => {
	const ydoc = docWith((fragment) => fragment.insert(0, [
		paragraph('block0000001', [['Keep ', null], ['added', { suggestionInsert: SUGGESTION }], ['gone', { suggestionDelete: { ...SUGGESTION, id: 's_2' } }]]),
		paragraph('block0000002', [['Keep gone', null]])
	]));
	const { blocks, suggestions } = docView(ydoc);
	assert.equal(blocks[0].text, 'Keep gone');
	assert.deepEqual(blocks[0].node, { type: 'paragraph', content: [{ type: 'text', text: 'Keep gone' }] });
	// Pending suggestions never change the hash: the block hashes like its plain twin.
	assert.equal(blocks[0].hash, blocks[1].hash);
	assert.deepEqual(suggestions.map((s) => [s.id, s.kind, s.blockIds, s.source, s.requestId, s.streaming]), [
		['s_1', 'insert', ['block0000001'], 'agent', 'req-1', false],
		['s_2', 'delete', ['block0000001'], 'agent', 'req-1', false]
	]);
});

test('the hash is SHA-256 of the canonical JSON: sorted keys, no whitespace', () => {
	const view = acceptedView({ type: 'heading', attrs: { level: 2, blockId: 'x' }, content: [{ type: 'text', text: 'T' }] });
	assert.deepEqual(view, { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'T' }] });
	const expected = require('node:crypto').createHash('sha256')
		.update('{"attrs":{"level":2},"content":[{"text":"T","type":"text"}],"type":"heading"}').digest('hex');
	assert.equal(blockHash(view), expected);
});

test('children of a proposed block are blocks with a parentId; the proposed block is a suggestion', () => {
	const ydoc = docWith((fragment) => {
		const proposed = new Y.XmlElement('proposedBlock');
		proposed.setAttribute('blockId', 'proposed0001');
		proposed.setAttribute('op', 'insert');
		proposed.setAttribute('streaming', true);
		for (const [key, value] of Object.entries({ ...SUGGESTION, id: 's_3' })) {
			proposed.setAttribute(key, value);
		}
		proposed.insert(0, [paragraph('child0000001', [['New text', null]])]);
		fragment.insert(0, [paragraph('block0000001', [['Before', null]]), proposed, paragraph(null, [['No id', null]])]);
	});
	const { blocks, suggestions, notes } = docView(ydoc);
	assert.deepEqual(blocks.map((block) => [block.blockId, block.parentId, block.text]), [
		['block0000001', null, 'Before'],
		['child0000001', 'proposed0001', 'New text']
	]);
	assert.deepEqual(suggestions, [{
		id: 's_3', kind: 'proposedBlock', source: 'agent', authorId: 'agent-1', requestId: 'req-1', streaming: true,
		blockIds: ['child0000001']
	}]);
	assert.deepEqual(notes, []);
});
