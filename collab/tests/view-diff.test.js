const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDocView } = require('../src/intents/doc-view');
const { diffViews, isEmptyDiff } = require('../src/intents/view-diff');
const { element, text, ydocWith } = require('./support/ydoc-builder');

const paragraph = (blockId, content) => element('paragraph', { blockId }, [content]);
const viewOf = (...blocks) => buildDocView(ydocWith(...blocks));

/**
 * Applies a diff to a view the way an agent would, to check the lists are
 * complete and in an order that can be applied.
 */
function applyDiff(view, diff) {
	let blocks = view.blocks.slice();
	for (const change of diff.blocks) {
		blocks = blocks.filter((block) => block.blockId !== change.blockId);
		if (change.op === 'upsert') {
			const { op, after, ...block } = change;
			const index = after === null ? 0 : blocks.findIndex((other) => other.blockId === after) + 1;
			assert.ok(after === null || index > 0, `after ${after} is known when ${block.blockId} is upserted`);
			blocks.splice(index, 0, block);
		}
	}
	const byId = (entries, changes) => {
		const result = new Map(entries.map((entry) => [entry.id, entry]));
		for (const { op, ...entry } of changes) {
			if (op === 'delete') {
				result.delete(entry.id);
			} else {
				result.set(entry.id, entry);
			}
		}
		return [...result.values()];
	};
	return { blocks, suggestions: byId(view.suggestions, diff.suggestions), notes: byId(view.notes, diff.notes) };
}

function assertApplies(before, after) {
	const diff = diffViews(before, after);
	const applied = applyDiff(before, diff);
	assert.deepEqual(applied.blocks, after.blocks);
	assert.deepEqual(new Set(applied.suggestions.map((s) => JSON.stringify(s))), new Set(after.suggestions.map((s) => JSON.stringify(s))));
	assert.deepEqual(new Set(applied.notes.map((n) => JSON.stringify(n))), new Set(after.notes.map((n) => JSON.stringify(n))));
	return diff;
}

test('the same doc gives an empty diff', () => {
	const view = viewOf(paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b'));
	assert.ok(isEmptyDiff(diffViews(view, viewOf(paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b')))));
});

test('an edit upserts only the edited block, with the block before it as after', () => {
	const before = viewOf(paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b'), paragraph('p00000000003', 'c'));
	const after = viewOf(paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b!'), paragraph('p00000000003', 'c'));

	const diff = assertApplies(before, after);
	assert.deepEqual(diff.blocks, [{ op: 'upsert', ...after.blocks[1], after: 'p00000000001' }]);
	assert.equal(diff.blocks[0].text, 'b!');
});

test('an insert upserts the new block only; the blocks below it do not move', () => {
	const before = viewOf(paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b'));
	const after = viewOf(paragraph('p00000000009', 'new'), paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b'));

	const diff = assertApplies(before, after);
	assert.deepEqual(diff.blocks.map((change) => [change.op, change.blockId, change.after]), [['upsert', 'p00000000009', null]]);
});

test('a move upserts the moved block after its new neighbour', () => {
	const before = viewOf(paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b'), paragraph('p00000000003', 'c'));
	const after = viewOf(paragraph('p00000000002', 'b'), paragraph('p00000000003', 'c'), paragraph('p00000000001', 'a'));

	const diff = assertApplies(before, after);
	assert.deepEqual(diff.blocks.map((change) => [change.op, change.blockId, change.after]), [['upsert', 'p00000000001', 'p00000000003']]);
});

test('a delete comes first; moves, edits and inserts together still apply', () => {
	const before = viewOf(
		paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b'), paragraph('p00000000003', 'c'),
		paragraph('p00000000004', 'd'), paragraph('p00000000005', 'e')
	);
	const after = viewOf(
		paragraph('p00000000005', 'e'), paragraph('p00000000001', 'a'), paragraph('p00000000009', 'new'),
		paragraph('p00000000004', 'd!'), paragraph('p00000000003', 'c')
	);

	const diff = assertApplies(before, after);
	assert.deepEqual(diff.blocks[0], { op: 'delete', blockId: 'p00000000002' });
	// a and c keep their order; e and d move (d also changed) and p00000000009 is new
	assert.deepEqual(diff.blocks.slice(1).map((change) => [change.blockId, change.after]), [
		['p00000000005', null], ['p00000000009', 'p00000000001'], ['p00000000004', 'p00000000009']
	]);
});

test('wrapping a block in a proposed delete upserts it with its parentId; a proposed insert changes only suggestions', () => {
	const attrs = { id: 's_000000000001', source: 'agent', authorId: 'u1', requestId: 'r1' };
	const before = viewOf(paragraph('p00000000001', 'a'), paragraph('p00000000002', 'b'));
	const after = viewOf(
		element('proposedBlock', { blockId: 'pb0000000001', op: 'delete', ...attrs }, [paragraph('p00000000001', 'a')]),
		element('proposedBlock', { blockId: 'pb0000000002', op: 'insert', ...attrs }, [paragraph('p00000000009', 'x')]),
		paragraph('p00000000002', 'b')
	);

	const diff = assertApplies(before, after);
	assert.deepEqual(diff.blocks.map((change) => [change.op, change.blockId, change.parentId]), [['upsert', 'p00000000001', 'pb0000000001']]);
	assert.deepEqual(diff.suggestions.map((change) => [change.op, change.id, change.kind]), [['upsert', 's_000000000001', 'proposedBlock']]);
});

test('suggestions and notes are upserted when added or changed and deleted by id when gone', () => {
	const mark = (id) => ({ suggestionInsert: { id, source: 'agent', authorId: 'u1', requestId: 'r1' } });
	const before = buildDocView(ydocWith(element('paragraph', { blockId: 'p00000000001' }, ['a', text('x', mark('s_000000000001'))])));
	const afterDoc = ydocWith(element('paragraph', { blockId: 'p00000000001' }, ['a', text('y', mark('s_000000000002'))]));
	afterDoc.getMap('notes').set('n_1', { blockId: 'p00000000001', text: 'check', state: 'open' });
	const after = buildDocView(afterDoc);

	const diff = assertApplies(before, after);
	assert.deepEqual(diff.blocks, [], 'pending text does not touch the accepted block');
	assert.deepEqual(diff.suggestions.map((change) => [change.op, change.id]), [['delete', 's_000000000001'], ['upsert', 's_000000000002']]);
	assert.deepEqual(diff.notes.map((change) => [change.op, change.id, change.text]), [['upsert', 'n_1', 'check']]);

	const resolvedDoc = ydocWith(element('paragraph', { blockId: 'p00000000001' }, ['a']));
	resolvedDoc.getMap('notes').set('n_1', { blockId: 'p00000000001', text: 'check', state: 'resolved' });
	const resolved = buildDocView(resolvedDoc);
	assert.deepEqual(diffViews(after, resolved).notes.map((change) => [change.op, change.state]), [['upsert', 'resolved']]);
	assert.deepEqual(diffViews(resolved, before).notes, [{ op: 'delete', id: 'n_1' }]);
});

test('a note field named op cannot turn an upsert into a delete; array values are not notes', () => {
	const before = viewOf(paragraph('p00000000001', 'a'));
	const afterDoc = ydocWith(paragraph('p00000000001', 'a'));
	afterDoc.getMap('notes').set('n_1', { op: 'delete', text: 't' });
	afterDoc.getMap('notes').set('n_2', [1, 2]);
	const after = buildDocView(afterDoc);

	assert.deepEqual(after.notes.map((note) => note.id), ['n_1']);
	assert.deepEqual(diffViews(before, after).notes.map((change) => [change.op, change.id]), [['upsert', 'n_1']]);
});
