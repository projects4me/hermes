const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { blockHash, buildDocView } = require('../src/intents/doc-view');
const { canonicalJson } = require('../src/intents/canonical-json');
const { element, text, ydocWith } = require('./support/ydoc-builder');

const insertMark = (id, extra = {}) => ({ suggestionInsert: { id, source: 'agent', authorId: 'u1', requestId: 'r1', ...extra } });
const deleteMark = (id) => ({ suggestionDelete: { id, source: 'agent', authorId: 'u1', requestId: 'r1' } });

test('canonicalJson sorts keys at every level and has no whitespace', () => {
	assert.equal(canonicalJson({ b: 1, a: [{ d: null, c: 'x' }], e: undefined }), '{"a":[{"c":"x","d":null}],"b":1}');
});

test('the hash is SHA-256 of the canonical accepted view without block ids, stable across key order and ids', () => {
	const one = { type: 'heading', attrs: { blockId: 'h00000000001', level: 2 }, content: [{ type: 'text', text: 'Title' }] };
	const two = { content: [{ text: 'Title', type: 'text' }], attrs: { level: 2, blockId: 'h00000000999' }, type: 'heading' };
	const expected = crypto.createHash('sha256')
		.update('{"attrs":{"level":2},"content":[{"text":"Title","type":"text"}],"type":"heading"}')
		.digest('hex');

	assert.equal(blockHash(one), expected);
	assert.equal(blockHash(two), expected);
	assert.match(expected, /^[0-9a-f]{64}$/);

	const nested = (outer, inner) => ({ type: 'blockquote', attrs: { blockId: outer },
		content: [{ type: 'paragraph', attrs: { blockId: inner }, content: [{ type: 'text', text: 'q' }] }] });
	assert.equal(blockHash(nested('b00000000001', 'p00000000001')), blockHash(nested('b00000000002', 'p00000000002')));
	assert.notEqual(blockHash(nested('b00000000001', 'p00000000001')), blockHash(one));
});

test('pending suggestions do not change the accepted view or the hash of a block', () => {
	const plain = buildDocView(ydocWith(
		element('paragraph', { blockId: 'p00000000001' }, ['plain old end'])
	));
	const suggested = buildDocView(ydocWith(
		element('paragraph', { blockId: 'p00000000001' }, [
			'plain ', text('new ', insertMark('s_000000000001')), text('old ', deleteMark('s_000000000002')), 'end'
		])
	));

	assert.deepEqual(suggested.blocks, plain.blocks);
	assert.equal(plain.blocks[0].text, 'plain old end');
	assert.deepEqual(plain.blocks[0].node, {
		type: 'paragraph', attrs: { blockId: 'p00000000001' }, content: [{ type: 'text', text: 'plain old end' }]
	});
});

test('other marks stay in the accepted view, in one order whatever order Yjs stored them in', () => {
	const view = (marks) => buildDocView(ydocWith(element('paragraph', { blockId: 'p00000000001' }, [text('bold', marks)])));
	const a = view({ bold: true, italic: true });
	const b = view({ italic: true, bold: true });

	assert.deepEqual(a.blocks[0].node.content, [{ type: 'text', text: 'bold', marks: [{ type: 'bold' }, { type: 'italic' }] }]);
	assert.equal(a.blocks[0].hash, b.blocks[0].hash);
});

test('the plain text is the base of offsets: textblocks separated by \\n, a hard break is one character', () => {
	const view = buildDocView(ydocWith(
		element('paragraph', { blockId: 'p00000000001' }, [
			element('hardBreak')
		]),
		element('blockquote', { blockId: 'q00000000001' }, [
			element('paragraph', { blockId: 'p00000000002' }, ['one']),
			element('paragraph', { blockId: 'p00000000003' }, []),
			element('paragraph', { blockId: 'p00000000004' }, ['two'])
		]),
		element('horizontalRule', { blockId: 'r00000000001' }),
		element('paragraph', { blockId: 'p00000000005' }, ['ab', text('xx', insertMark('s_000000000001')), 'cd'])
	));

	assert.deepEqual(view.blocks.map((block) => [block.blockId, block.text]), [
		['p00000000001', '\n'],
		['q00000000001', 'one\n\ntwo'],
		['r00000000001', ''],
		['p00000000005', 'abcd']
	]);
	// replaceText {from: 2, to: 4} on p00000000005 addresses "cd" of the accepted view
	assert.equal(view.blocks[3].text.slice(2, 4), 'cd');
});

test('a proposed delete lists its children with parentId; a proposed insert shows only as a suggestion', () => {
	const view = buildDocView(ydocWith(
		element('paragraph', { blockId: 'p00000000001' }, ['kept']),
		element('proposedBlock', { blockId: 'pb0000000001', op: 'delete', id: 's_000000000001', source: 'agent',
			authorId: 'u1', requestId: 'r1' }, [
			element('paragraph', { blockId: 'p00000000002' }, ['going'])
		]),
		element('proposedBlock', { blockId: 'pb0000000002', op: 'insert', id: 's_000000000001', source: 'agent',
			authorId: 'u1', requestId: 'r1', streaming: true }, [
			element('paragraph', { blockId: 'p00000000003' }, ['coming'])
		])
	));

	assert.deepEqual(view.blocks.map((block) => [block.blockId, block.parentId, block.text]), [
		['p00000000001', null, 'kept'],
		['p00000000002', 'pb0000000001', 'going']
	]);
	assert.deepEqual(view.suggestions, [{
		id: 's_000000000001', kind: 'proposedBlock', blockIds: ['pb0000000001', 'pb0000000002'],
		source: 'agent', authorId: 'u1', requestId: 'r1', streaming: true
	}]);
});

test('suggestion marks are listed once per id with the blocks they are in; a replace reads as an insert', () => {
	const view = buildDocView(ydocWith(
		element('paragraph', { blockId: 'p00000000001' }, [
			text('old', deleteMark('s_000000000001')), text('new', insertMark('s_000000000001')), ' and ',
			text('gone', deleteMark('s_000000000002'))
		]),
		element('bulletList', { blockId: 'l00000000001' }, [
			element('listItem', {}, [element('paragraph', { blockId: 'p00000000002' }, [text('more', insertMark('s_000000000001'))])])
		])
	));

	assert.deepEqual(view.suggestions, [
		{ id: 's_000000000001', kind: 'insert', blockIds: ['p00000000001', 'l00000000001'], source: 'agent', authorId: 'u1',
			requestId: 'r1', streaming: false },
		{ id: 's_000000000002', kind: 'delete', blockIds: ['p00000000001'], source: 'agent', authorId: 'u1',
			requestId: 'r1', streaming: false }
	]);
});

test('notes come from the Y.Map notes, oldest first, with the key as id', () => {
	const ydoc = ydocWith(element('paragraph', { blockId: 'p00000000001' }, ['x']));
	const notes = ydoc.getMap('notes');
	notes.set('n_b', { blockId: 'p00000000001', text: 'later', state: 'open', createdAt: '2026-12-04T10:00:01Z' });
	notes.set('n_a', { blockId: 'p00000000001', text: 'first', state: 'open', createdAt: '2026-12-04T10:00:00Z' });

	assert.deepEqual(buildDocView(ydoc).notes.map((note) => [note.id, note.text]), [['n_a', 'first'], ['n_b', 'later']]);
});

test('blocks without an id or with an id already seen are left out until normalized', () => {
	const view = buildDocView(ydocWith(
		element('paragraph', { blockId: 'p00000000001' }, ['first']),
		element('paragraph', {}, ['no id']),
		element('paragraph', { blockId: 'p00000000001' }, ['duplicate'])
	));

	assert.deepEqual(view.blocks.map((block) => block.text), ['first']);
});
