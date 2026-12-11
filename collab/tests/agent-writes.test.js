const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const { EDITOR_FIELD, editorJson } = require('deltos');
const { buildDocView } = require('../src/intents/doc-view');
const { createProposeHandler } = require('../src/intents/handlers/propose');
const { createNoteHandler } = require('../src/intents/handlers/note');
const { watchNoteOrphans } = require('../src/intents/note-orphans');
const { LeaseBook } = require('../src/intents/lease-book');
const { element, text, ydocWith } = require('./support/ydoc-builder');

const SESSION = Object.freeze({ id: 'sess-1', documentName: 'doc:doc-1', requestId: 'req-1', userId: 'agent-1', actedFor: 'user-a' });
const NOW = new Date('2026-12-04T10:00:00.000Z');
const LIMITS = { maxChangesPerPropose: 50, maxOpenSuggestions: 20, maxOpenNotes: 100 };
const ATTRIBUTION = { source: 'agent', authorId: 'agent-1', actedFor: 'user-a', requestId: 'req-1', createdAt: NOW.toISOString() };

const paragraph = (blockId, ...runs) => element('paragraph', { blockId }, runs);
const insertMark = (id) => ({ suggestionInsert: { id, source: 'agent', authorId: 'agent-1', requestId: 'req-1' } });
const newParagraph = (content) => ({ type: 'paragraph', content: [{ type: 'text', text: content }] });

function handlers({ writer = true, limits = {} } = {}) {
	const options = { view: buildDocView, hasConnectedWriter: () => writer, leases: new LeaseBook(), limits: { ...LIMITS, ...limits }, now: () => NOW };
	return { propose: createProposeHandler(options), note: createNoteHandler(options) };
}

/** The read set of every block of the doc's view, as the agent copies it from the feed. */
function readSetOf(ydoc, ...blockIds) {
	return buildDocView(ydoc).blocks
		.filter((block) => blockIds.length === 0 || blockIds.includes(block.blockId))
		.map(({ blockId, hash }) => ({ blockId, hash }));
}

function sampleDoc() {
	return ydocWith(paragraph('p00000000001', 'Contacts are kept'), paragraph('p00000000002', 'Second'), paragraph('p00000000003', 'Third'));
}

/** Runs a handler and returns its answer: the ok fields, or the error's code and details. */
function answer(handler, document, message) {
	try {
		return { ok: handler({ session: SESSION, document, message }) };
	} catch (error) {
		return { code: error.code, details: error.details, message: error.message };
	}
}

function propose(ydoc, changes, extra = {}) {
	return answer(handlers().propose, ydoc, { type: 'propose', ref: 'p1', readSet: readSetOf(ydoc), changes, ...extra });
}

function topLevel(ydoc) {
	return editorJson(ydoc).content;
}

test('insertBlocks adds one proposed block of op insert holding the content, with new block ids and the attribution', () => {
	const ydoc = sampleDoc();
	const origins = [];
	ydoc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
	const { ok } = propose(ydoc, [{ op: 'insertBlocks', after: 'p00000000001', content: [newParagraph('New one'), newParagraph('New two')] }], { reason: 'Adds the fields' });

	assert.match(ok.suggestionIds[0], /^s_[0-9a-z]{12}$/);
	assert.equal(ok.blockIds.length, 1);
	assert.deepEqual(origins, ['agent:sess-1'], 'one transaction, with the session origin');
	const proposed = topLevel(ydoc)[1];
	assert.equal(proposed.type, 'proposedBlock');
	assert.deepEqual(proposed.attrs, {
		blockId: ok.blockIds[0], op: 'insert', streaming: false, id: ok.suggestionIds[0], reason: 'Adds the fields', ...ATTRIBUTION, ownerOnly: false
	});
	assert.deepEqual(proposed.content.map((node) => node.content[0].text), ['New one', 'New two']);
	const ids = proposed.content.map((node) => node.attrs.blockId);
	ids.forEach((id) => assert.match(id, /^[0-9a-z]{12}$/));
	assert.equal(new Set([...ids, 'p00000000001', 'p00000000002', 'p00000000003', ok.blockIds[0]]).size, 6);
	assert.deepEqual(buildDocView(ydoc).blocks.map((block) => block.blockId), ['p00000000001', 'p00000000002', 'p00000000003'], 'accepted view unchanged');
});

test('insertBlocks after null inserts at the start of the doc', () => {
	const ydoc = sampleDoc();
	const { ok } = propose(ydoc, [{ op: 'insertBlocks', after: null, content: [newParagraph('First')] }]);
	assert.equal(topLevel(ydoc)[0].attrs.id, ok.suggestionIds[0]);
	assert.equal(topLevel(ydoc)[0].attrs.reason ?? null, null);
});

test('replaceText marks the range deleted and inserts the text after it, with one suggestion id, at accepted-view offsets', () => {
	const ydoc = new Y.Doc();
	const block = new Y.XmlElement('paragraph');
	block.setAttribute('blockId', 'p00000000001');
	ydoc.getXmlFragment(EDITOR_FIELD).insert(0, [block]);
	block.insert(0, [new Y.XmlText('Contacts are'), new Y.XmlElement('hardBreak'), new Y.XmlText('kept')]);
	const before = buildDocView(ydoc).blocks[0];
	assert.equal(before.text, 'Contacts are\nkept');
	const { ok } = propose(ydoc, [{ op: 'replaceText', blockId: 'p00000000001', from: 13, to: 17, text: 'stored' }]);
	assert.deepEqual(ok.blockIds, []);
	const [id] = ok.suggestionIds;
	const runs = topLevel(ydoc)[0].content.filter((node) => node.type === 'text');
	assert.deepEqual(runs.map((run) => [run.text, (run.marks || []).map((mark) => mark.type)]), [
		['Contacts are', []], ['kept', ['suggestionDelete']], ['stored', ['suggestionInsert']]
	]);
	// y-prosemirror leaves out attributes that are null; deltos sets ownerOnly false on an asked suggestion.
	assert.deepEqual({ reason: null, ...runs[1].marks[0].attrs }, { id, reason: null, ...ATTRIBUTION, ownerOnly: false });
	assert.equal(runs[2].marks[0].attrs.id, id);
	assert.equal(buildDocView(ydoc).blocks[0].hash, before.hash, 'the agent\'s own suggestion never makes its read set stale');
});

test('replaceText with an empty text is a pure delete, and from = to a pure insert', () => {
	const ydoc = sampleDoc();
	propose(ydoc, [
		{ op: 'replaceText', blockId: 'p00000000001', from: 0, to: 9, text: '' },
		{ op: 'replaceText', blockId: 'p00000000002', from: 6, to: 6, text: ' part' }
	]);
	const [first, second] = topLevel(ydoc);
	assert.deepEqual(first.content.map((run) => [run.text, run.marks?.[0]?.type]), [['Contacts ', 'suggestionDelete'], ['are kept', undefined]]);
	assert.deepEqual(second.content.map((run) => [run.text, run.marks?.[0]?.type]), [['Second', undefined], [' part', 'suggestionInsert']]);
});

test('deleteBlocks wraps the blocks unchanged in one proposed block of op delete', () => {
	const ydoc = sampleDoc();
	const { ok } = propose(ydoc, [{ op: 'deleteBlocks', blockIds: ['p00000000002', 'p00000000003'] }]);
	const proposed = topLevel(ydoc)[1];
	assert.equal(topLevel(ydoc).length, 2);
	assert.equal(proposed.attrs.op, 'delete');
	assert.equal(proposed.attrs.id, ok.suggestionIds[0]);
	assert.deepEqual(proposed.content.map((node) => node.attrs.blockId), ['p00000000002', 'p00000000003']);
	assert.deepEqual(buildDocView(ydoc).blocks.map((block) => [block.blockId, block.parentId]), [
		['p00000000001', null], ['p00000000002', ok.blockIds[0]], ['p00000000003', ok.blockIds[0]]
	]);
});

test('replaceBlocks makes a delete then an insert proposed block with the same suggestion id', () => {
	const ydoc = sampleDoc();
	const { ok } = propose(ydoc, [{ op: 'replaceBlocks', blockIds: ['p00000000002'], content: [newParagraph('Instead')] }]);
	const [, removed, added, last] = topLevel(ydoc);
	assert.deepEqual([removed.attrs.op, added.attrs.op], ['delete', 'insert']);
	assert.equal(removed.attrs.id, ok.suggestionIds[0]);
	assert.equal(added.attrs.id, ok.suggestionIds[0]);
	assert.deepEqual(ok.blockIds, [removed.attrs.blockId, added.attrs.blockId]);
	assert.equal(last.attrs.blockId, 'p00000000003');
});

test('every change gets its own suggestion id, returned in order, all in one transaction', () => {
	const ydoc = sampleDoc();
	let transactions = 0;
	ydoc.on('afterTransaction', () => transactions++);
	const { ok } = propose(ydoc, [
		{ op: 'replaceText', blockId: 'p00000000001', from: 0, to: 8, text: 'People' },
		{ op: 'deleteBlocks', blockIds: ['p00000000002'] },
		{ op: 'insertBlocks', after: 'p00000000003', content: [newParagraph('End')] }
	]);
	assert.equal(transactions, 1);
	assert.equal(new Set(ok.suggestionIds).size, 3);
	assert.deepEqual(buildDocView(ydoc).suggestions.map((suggestion) => suggestion.id), ok.suggestionIds);
});

test('a propose that fails on its last change changes nothing', () => {
	const ydoc = sampleDoc();
	const before = Y.encodeStateAsUpdate(ydoc);
	const result = propose(ydoc, [
		{ op: 'insertBlocks', after: 'p00000000001', content: [newParagraph('Fine')] },
		{ op: 'insertBlocks', after: 'p00000000002', content: [{ type: 'notANode' }] }
	]);
	assert.equal(result.code, 'invalid_content');
	assert.equal(result.details.change, 1);
	assert.deepEqual(Y.encodeStateAsUpdate(ydoc), before);
});

test('content with block ids, suggestion marks or proposed blocks is invalid_content', () => {
	const ydoc = sampleDoc();
	const insert = (content) => propose(ydoc, [{ op: 'insertBlocks', after: null, content }]);
	assert.equal(insert([{ type: 'paragraph', attrs: { blockId: 'k00000000001' } }]).code, 'invalid_content');
	assert.equal(insert([{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'suggestionInsert' }] }] }]).code, 'invalid_content');
	assert.equal(insert([{ type: 'proposedBlock', content: [newParagraph('x')] }]).code, 'invalid_content');
	assert.equal(insert([{ type: 'text', text: 'inline' }]).code, 'invalid_content');
	assert.equal(topLevel(ydoc).length, 3);
});

test('the checks run in the contract order and only the first failure is answered', () => {
	const ydoc = ydocWith(
		paragraph('p00000000001', 'One'),
		paragraph('p00000000002', 'Two ', text('more', insertMark('s_000000000009'))),
		paragraph('p00000000003', 'Three')
	);
	const fresh = readSetOf(ydoc);
	const staleSet = fresh.map((entry) => (entry.blockId === 'p00000000003' ? { ...entry, hash: '0'.repeat(64) } : entry));
	const bad = [{ type: 'notANode' }];
	const run = (changes, readSet = fresh, limits = {}) => answer(handlers({ limits }).propose, ydoc, { type: 'propose', ref: 'p', readSet, changes });
	const conflicting = { op: 'replaceText', blockId: 'p00000000002', from: 0, to: 1, text: 'X' };
	const invalid = { op: 'insertBlocks', after: 'p00000000001', content: bad };

	// 1. shape and limits
	assert.equal(run([{ op: 'move' }]).code, 'bad_message');
	assert.equal(run([invalid, conflicting], fresh, { maxChangesPerPropose: 1 }).code, 'too_large');
	// 2. targets in the read set (before stale)
	const unread = run([invalid, conflicting], staleSet.filter((entry) => entry.blockId !== 'p00000000002'));
	assert.equal(unread.code, 'bad_message');
	assert.deepEqual(unread.details.blockIds, ['p00000000002']);
	// 3. read-set hashes, a missing block included
	const stale = run([invalid, conflicting], [...staleSet, { blockId: 'gone00000000', hash: 'a'.repeat(64) }]);
	assert.equal(stale.code, 'stale');
	assert.deepEqual(stale.details.changed, ['p00000000003', 'gone00000000']);
	// 4. placement in the doc: offsets past the text
	assert.equal(run([invalid, { op: 'replaceText', blockId: 'p00000000003', from: 0, to: 9, text: 'X' }]).code, 'bad_message');
	// 5. content
	assert.equal(run([conflicting, invalid]).code, 'invalid_content');
	// 6. pending suggestion
	const conflict = run([conflicting]);
	assert.equal(conflict.code, 'conflict');
	assert.deepEqual(conflict.details, { suggestionId: 's_000000000009', blockId: 'p00000000002' });
	// 7. pending limits: the doc's suggestion of this request counts
	const limited = run([{ op: 'deleteBlocks', blockIds: ['p00000000003'] }], fresh, { maxOpenSuggestions: 1 });
	assert.equal(limited.code, 'too_many_pending');
	assert.equal(topLevel(ydoc).length, 3, 'nothing applied');
});

test('blocks of deleteBlocks must be consecutive, in order, and one block takes one change', () => {
	const ydoc = sampleDoc();
	assert.equal(propose(ydoc, [{ op: 'deleteBlocks', blockIds: ['p00000000001', 'p00000000003'] }]).code, 'bad_message');
	assert.equal(propose(ydoc, [{ op: 'deleteBlocks', blockIds: ['p00000000002', 'p00000000001'] }]).code, 'bad_message');
	assert.equal(propose(ydoc, [
		{ op: 'deleteBlocks', blockIds: ['p00000000002'] },
		{ op: 'replaceText', blockId: 'p00000000002', from: 0, to: 1, text: 'x' }
	]).code, 'bad_message');
});

test('a target inside a proposed block is a conflict naming its suggestion', () => {
	const ydoc = sampleDoc();
	const { ok } = propose(ydoc, [{ op: 'deleteBlocks', blockIds: ['p00000000002'] }]);
	const result = propose(ydoc, [{ op: 'replaceText', blockId: 'p00000000002', from: 0, to: 1, text: 'x' }]);
	assert.equal(result.code, 'conflict');
	assert.equal(result.details.suggestionId, ok.suggestionIds[0]);
	assert.equal(propose(ydoc, [{ op: 'insertBlocks', after: 'p00000000002', content: [newParagraph('x')] }]).code, 'conflict');
});

test('writes are refused with no_writer while no person with write access is connected', () => {
	const ydoc = sampleDoc();
	const { propose: proposeHandler, note } = handlers({ writer: false });
	assert.equal(answer(proposeHandler, ydoc, { type: 'propose', changes: [] }).code, 'no_writer');
	assert.equal(answer(note, ydoc, { type: 'note' }).code, 'no_writer');
});

function note(ydoc, message, options) {
	return answer(handlers(options).note, ydoc, { type: 'note', ref: 'n1', readSet: readSetOf(ydoc, 'p00000000001'), blockId: 'p00000000001', text: 'Contradicts Access', ...message });
}

test('note stores the note in the notes map with the attribution, and answers its id', () => {
	const ydoc = sampleDoc();
	const origins = [];
	ydoc.on('afterTransaction', (transaction) => origins.push(transaction.origin));
	const { ok } = note(ydoc, { quote: { from: 0, to: 8 }, severity: 'warning' });
	assert.match(ok.noteId, /^n_[0-9a-z]{12}$/);
	assert.deepEqual(origins, ['agent:sess-1']);
	const { createdAt, ...attribution } = ATTRIBUTION;
	assert.deepEqual(buildDocView(ydoc).notes, [{
		id: ok.noteId, blockId: 'p00000000001', text: 'Contradicts Access', quote: { from: 0, to: 8 }, severity: 'warning', state: 'open',
		...attribution, createdAt
	}]);
	const plain = note(ydoc, {});
	assert.equal(buildDocView(ydoc).notes.find((entry) => entry.id === plain.ok.noteId).severity, 'info');
	assert.equal(buildDocView(ydoc).notes.find((entry) => entry.id === plain.ok.noteId).quote, null);
});

test('note refusals follow the contract order', () => {
	const ydoc = sampleDoc();
	assert.equal(note(ydoc, { text: 'x'.repeat(2001) }).code, 'bad_message');
	assert.equal(note(ydoc, { severity: 'error' }).code, 'bad_message');
	assert.equal(note(ydoc, { blockId: 'p00000000002' }).code, 'bad_message', 'target not in the read set');
	assert.equal(note(ydoc, { readSet: [{ blockId: 'p00000000001', hash: 'f'.repeat(64) }] }).code, 'stale');
	assert.equal(note(ydoc, { quote: { from: 0, to: 99 } }).code, 'bad_message');
	note(ydoc, {});
	assert.equal(note(ydoc, {}, { limits: { maxOpenNotes: 1 } }).code, 'too_many_pending');
	const { ok } = propose(ydoc, [{ op: 'deleteBlocks', blockIds: ['p00000000001'] }]);
	const conflict = note(ydoc, {});
	assert.equal(conflict.code, 'conflict');
	assert.equal(conflict.details.suggestionId, ok.suggestionIds[0]);
});

test('an open note whose block is deleted becomes orphaned; a resolved one stays as it is', () => {
	const ydoc = sampleDoc();
	watchNoteOrphans(ydoc);
	const open = note(ydoc, {}).ok.noteId;
	const resolved = note(ydoc, {}).ok.noteId;
	const kept = note(ydoc, { blockId: 'p00000000002', readSet: readSetOf(ydoc, 'p00000000002') }).ok.noteId;
	ydoc.getMap('notes').get(resolved).set('state', 'resolved');

	// Wrapped in a delete suggestion, the block is still in the doc.
	propose(ydoc, [{ op: 'deleteBlocks', blockIds: ['p00000000001'] }]);
	assert.equal(ydoc.getMap('notes').get(open).get('state'), 'open');

	ydoc.transact(() => ydoc.getXmlFragment(EDITOR_FIELD).delete(0, 1), { context: { userId: 'user-a' } });
	const states = Object.fromEntries(buildDocView(ydoc).notes.map((entry) => [entry.id, entry.state]));
	assert.deepEqual(states, { [open]: 'orphaned', [resolved]: 'resolved', [kept]: 'open' });
});

test('notes already orphaned when a doc loads are marked at once', () => {
	const ydoc = sampleDoc();
	const id = note(ydoc, {}).ok.noteId;
	ydoc.getXmlFragment(EDITOR_FIELD).delete(0, 1);
	watchNoteOrphans(ydoc);
	assert.equal(ydoc.getMap('notes').get(id).get('state'), 'orphaned');
});

test('a proactive session\'s suggestions and notes carry ownerOnly (D-039)', () => {
	const ydoc = sampleDoc();
	const session = { ...SESSION, ownerOnly: true };
	const { propose: proposeHandler, note } = handlers();
	const ok = proposeHandler({ session, document: ydoc, message: { type: 'propose', ref: 'p1', readSet: readSetOf(ydoc), changes: [
		{ op: 'insertBlocks', after: 'p00000000001', content: [newParagraph('New')] },
		{ op: 'replaceText', blockId: 'p00000000002', from: 0, to: 6, text: 'Other' }
	] } });
	note({ session, document: ydoc, message: { type: 'note', ref: 'n1', readSet: readSetOf(ydoc, 'p00000000003'), blockId: 'p00000000003', text: 'Check this' } });
	const [, proposed, replaced] = topLevel(ydoc);
	assert.equal(proposed.attrs.ownerOnly, true);
	assert.deepEqual(replaced.content.map((node) => node.marks[0].attrs.ownerOnly), [true, true]);
	assert.equal(ok.suggestionIds.length, 2);
	const [noteEntry] = [...ydoc.getMap('notes').values()];
	assert.equal(noteEntry.get('ownerOnly'), true);
});
