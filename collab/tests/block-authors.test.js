const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const { EDITOR_FIELD } = require('deltos');
const { buildDocView } = require('../src/intents/doc-view');
const { ChangeFeed } = require('../src/intents/change-feed');
const { BLOCK_AUTHORS_MAP, MAX_AUTHORS, watchBlockAuthors } = require('../src/intents/block-authors');
const { element, ydocWith } = require('./support/ydoc-builder');

const paragraph = (blockId, ...runs) => element('paragraph', { blockId }, runs);
const personOrigin = (userId) => ({ context: { userId } });

function insertText(ydoc, blockIndex, offset, content, origin) {
	ydoc.transact(() => {
		ydoc.getXmlFragment(EDITOR_FIELD).get(blockIndex).get(0).insert(offset, content);
	}, origin);
}

function insertParagraph(ydoc, index, blockId, content, origin) {
	ydoc.transact(() => {
		const block = new Y.XmlElement('paragraph');
		block.setAttribute('blockId', blockId);
		const xmlText = new Y.XmlText();
		block.insert(0, [xmlText]);
		ydoc.getXmlFragment(EDITOR_FIELD).insert(index, [block]);
		xmlText.insert(0, content);
	}, origin);
}

const authorsOf = (ydoc) => Object.fromEntries(buildDocView(ydoc).blocks.map((block) => [block.blockId, block.authors]));

/** A feed whose timers run when `flush` is called. */
function feedOf(ydoc, socket = { buffered: 0 }) {
	const frames = [];
	const pending = [];
	let seq = 1;
	const feed = new ChangeFeed({
		document: ydoc, sessionId: 'sess-1', view: buildDocView, send: (frame) => frames.push(JSON.parse(frame)),
		takeSeq: () => seq++, bufferedBytes: () => socket.buffered, intervalMs: 250, bufferBytes: 1000,
		timers: { now: () => 0, setTimeout: (fn) => pending.push(fn), clearTimeout: () => {} }
	});
	feed.start(buildDocView(ydoc));
	return { frames, flush: () => pending.splice(0).forEach((fn) => fn()) };
}

test('blocks written before authors were recorded have empty authors', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'), paragraph('p00000000002', 'two'));
	watchBlockAuthors(ydoc);
	assert.deepEqual(authorsOf(ydoc), { p00000000001: [], p00000000002: [] });
});

test('two people editing a block are both its authors, in first-write order', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'), paragraph('p00000000002', 'two'));
	watchBlockAuthors(ydoc);
	insertText(ydoc, 0, 3, 'a', personOrigin('u2'));
	insertText(ydoc, 0, 4, 'b', personOrigin('u1'));
	insertText(ydoc, 0, 5, 'c', personOrigin('u2'));
	assert.deepEqual(authorsOf(ydoc), { p00000000001: ['u2', 'u1'], p00000000002: [] });
});

test('a block a person inserts is credited to them', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	watchBlockAuthors(ydoc);
	insertParagraph(ydoc, 1, 'p00000000002', 'new', personOrigin('u1'));
	assert.deepEqual(authorsOf(ydoc), { p00000000001: [], p00000000002: ['u1'] });
});

test('agents, restores and the server add no author', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	watchBlockAuthors(ydoc);
	insertText(ydoc, 0, 0, 'x', 'agent:sess-1');
	insertText(ydoc, 0, 0, 'y', 'restore');
	insertText(ydoc, 0, 0, 'z', 'notes');
	insertText(ydoc, 0, 0, 'w', { context: {} });
	insertParagraph(ydoc, 1, 'p00000000002', 'agent', 'agent:sess-1');
	assert.deepEqual(authorsOf(ydoc), { p00000000001: [], p00000000002: [] });
	assert.equal(ydoc.getMap(BLOCK_AUTHORS_MAP).size, 0, 'nothing is written');
});

test('authors are saved with the doc and survive a reload', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	watchBlockAuthors(ydoc);
	insertText(ydoc, 0, 3, 'a', personOrigin('u1'));

	const reloaded = new Y.Doc();
	Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(ydoc));
	watchBlockAuthors(reloaded);
	assert.deepEqual(authorsOf(reloaded), { p00000000001: ['u1'] });
	insertText(reloaded, 0, 0, 'b', personOrigin('u2'));
	assert.deepEqual(authorsOf(reloaded), { p00000000001: ['u1', 'u2'] });
});

test('snapshot blocks carry authors; changes upserts carry authors and by, the editors of the batch', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'), paragraph('p00000000002', 'two'));
	watchBlockAuthors(ydoc);
	insertText(ydoc, 0, 3, 'a', personOrigin('u1'));
	assert.deepEqual(buildDocView(ydoc).blocks[0].authors, ['u1']);

	const { frames, flush } = feedOf(ydoc);
	insertText(ydoc, 0, 0, 'b', personOrigin('u2'));
	insertText(ydoc, 1, 0, 'c', personOrigin('u3'));
	insertText(ydoc, 1, 0, 'd', personOrigin('u2'));
	insertText(ydoc, 1, 0, 'e', 'agent:sess-2');
	flush();
	assert.equal(frames.length, 1);
	const upserts = Object.fromEntries(frames[0].blocks.map((block) => [block.blockId, block]));
	assert.deepEqual(upserts.p00000000001.authors, ['u1', 'u2']);
	assert.deepEqual(upserts.p00000000001.by, ['u2']);
	assert.deepEqual(upserts.p00000000002.authors, ['u3', 'u2']);
	assert.deepEqual(upserts.p00000000002.by, ['u3', 'u2']);

	insertText(ydoc, 1, 0, 'f', 'agent:sess-2');
	flush();
	assert.equal(frames.length, 2);
	assert.deepEqual(frames[1].blocks[0].by, [], 'an agent-only batch has no editors');
	assert.deepEqual(frames[1].blocks[0].authors, ['u3', 'u2']);
});

test('an accepted agent suggestion is credited to the person who accepted it', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	watchBlockAuthors(ydoc);
	const mark = { suggestionInsert: { id: 's_000000000001', source: 'agent', authorId: 'agent-1', requestId: 'req-1' } };
	ydoc.transact(() => ydoc.getXmlFragment(EDITOR_FIELD).get(0).get(0).insert(3, ' more', mark), 'agent:sess-1');
	assert.deepEqual(authorsOf(ydoc), { p00000000001: [] });

	// Accepting removes the mark and keeps the text.
	ydoc.transact(() => ydoc.getXmlFragment(EDITOR_FIELD).get(0).get(0).format(3, 5, { suggestionInsert: null }), personOrigin('u1'));
	assert.deepEqual(authorsOf(ydoc), { p00000000001: ['u1'] });
});

test('malformed stored authors read as the valid user ids and are repaired on the next write', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'), paragraph('p00000000002', 'two'));
	const map = ydoc.getMap(BLOCK_AUTHORS_MAP);
	map.set('p00000000001', ['u1', 7, '', 'u1', null]);
	map.set('p00000000002', 'u9');
	watchBlockAuthors(ydoc);
	assert.deepEqual(authorsOf(ydoc), { p00000000001: ['u1'], p00000000002: [] });
	insertText(ydoc, 0, 0, 'x', personOrigin('u2'));
	insertText(ydoc, 1, 0, 'y', personOrigin('u3'));
	assert.deepEqual(map.get('p00000000001'), ['u1', 'u2']);
	assert.deepEqual(map.get('p00000000002'), ['u3']);
});

test('a block keeps at most MAX_AUTHORS authors', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	const full = Array.from({ length: MAX_AUTHORS + 5 }, (_, index) => `u${index}`);
	ydoc.getMap(BLOCK_AUTHORS_MAP).set('p00000000001', full);
	watchBlockAuthors(ydoc);
	insertText(ydoc, 0, 0, 'x', personOrigin('late'));
	assert.deepEqual(authorsOf(ydoc).p00000000001, full.slice(0, MAX_AUTHORS));
});

test('watching a doc twice records each author once', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	watchBlockAuthors(ydoc);
	watchBlockAuthors(ydoc);
	let writes = 0;
	ydoc.getMap(BLOCK_AUTHORS_MAP).observe(() => writes++);
	insertText(ydoc, 0, 0, 'x', personOrigin('u1'));
	assert.equal(writes, 1);
	assert.deepEqual(authorsOf(ydoc), { p00000000001: ['u1'] });
});

test('a batch dropped for a slow agent leaves no editors for the next batch', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'), paragraph('p00000000002', 'two'));
	watchBlockAuthors(ydoc);
	const socket = { buffered: 5000 };
	const { frames, flush } = feedOf(ydoc, socket);
	insertText(ydoc, 0, 0, 'a', personOrigin('u1'));
	flush();
	assert.equal(frames.length, 0, 'dropped while the socket is full');

	socket.buffered = 0;
	flush();
	assert.equal(frames[0].type, 'snapshot');
	assert.deepEqual(frames[0].blocks[0].authors, ['u1']);
	assert.equal(frames[0].blocks[0].by, undefined, 'snapshot blocks have no by');

	insertText(ydoc, 1, 0, 'b', personOrigin('u2'));
	flush();
	assert.deepEqual(frames[1].blocks.map((block) => [block.blockId, block.by]), [['p00000000002', ['u2']]]);
});

test('a block a person deletes is a delete without by', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'), paragraph('p00000000002', 'two'));
	watchBlockAuthors(ydoc);
	const { frames, flush } = feedOf(ydoc);
	ydoc.transact(() => ydoc.getXmlFragment(EDITOR_FIELD).delete(1, 1), personOrigin('u1'));
	flush();
	assert.equal(frames.length, 1);
	assert.deepEqual(frames[0].blocks, [{ op: 'delete', blockId: 'p00000000002' }]);
	assert.deepEqual(authorsOf(ydoc), { p00000000001: [] }, 'removing a block credits no one');
});
