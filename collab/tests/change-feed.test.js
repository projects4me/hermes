const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const { EDITOR_FIELD } = require('deltos');
const { buildDocView } = require('../src/intents/doc-view');
const { ChangeFeed } = require('../src/intents/change-feed');
const { DecisionWatcher } = require('../src/intents/decision-watcher');
const { classifyOrigin } = require('../src/intents/feed-origin');
const { element, text, ydocWith } = require('./support/ydoc-builder');

const SESSION = 'sess-1';
const insertMark = (id) => ({ suggestionInsert: { id, source: 'agent', authorId: 'agent-1', requestId: 'req-1' } });
const deleteMark = (id) => ({ suggestionDelete: { id, source: 'agent', authorId: 'agent-1', requestId: 'req-1' } });
const paragraph = (blockId, ...runs) => element('paragraph', { blockId }, runs);
const personOrigin = (userId) => ({ context: { userId } });

/** A clock the test moves by hand; timers fire when `tick` passes them. */
function fakeClock() {
	let now = 0;
	let nextId = 1;
	const pending = new Map();
	return {
		timers: {
			now: () => now,
			setTimeout: (fn, wait) => { const id = nextId++; pending.set(id, { fn, at: now + wait }); return id; },
			clearTimeout: (id) => pending.delete(id)
		},
		tick(ms) {
			const target = now + ms;
			for (;;) {
				const due = [...pending].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) {
					break;
				}
				pending.delete(due[0]);
				now = due[1].at;
				due[1].fn();
			}
			now = target;
		}
	};
}

function feedOf(ydoc, { bufferedBytes = () => 0, bufferBytes = 1000 } = {}) {
	const clock = fakeClock();
	const frames = [];
	let seq = 1;
	const feed = new ChangeFeed({
		document: ydoc, sessionId: SESSION, view: buildDocView, send: (frame) => frames.push(JSON.parse(frame)),
		takeSeq: () => seq++, bufferedBytes: () => bufferedBytes(), intervalMs: 250, bufferBytes, timers: clock.timers
	});
	feed.start(buildDocView(ydoc));
	return { clock, frames, feed };
}

function insertText(ydoc, blockIndex, offset, content, origin) {
	ydoc.transact(() => {
		const block = ydoc.getXmlFragment(EDITOR_FIELD).get(blockIndex);
		block.get(0).insert(offset, content);
	}, origin);
}

test('updates inside the interval are coalesced into one changes message, at most one per interval', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	const { clock, frames } = feedOf(ydoc);

	insertText(ydoc, 0, 3, 'a', personOrigin('u1'));
	clock.tick(0);
	assert.equal(frames.length, 1, 'the first change goes out at once');
	assert.equal(frames[0].type, 'changes');
	assert.equal(frames[0].seq, 1);

	insertText(ydoc, 0, 4, 'b', personOrigin('u1'));
	clock.tick(100);
	insertText(ydoc, 0, 5, 'c', personOrigin('u1'));
	clock.tick(100);
	assert.equal(frames.length, 1, 'nothing before 250 ms after the last message');
	clock.tick(50);
	assert.equal(frames.length, 2);
	assert.equal(frames[1].seq, 2);
	assert.equal(frames[1].blocks[0].text, 'oneabc');
	clock.tick(1000);
	assert.equal(frames.length, 2, 'nothing changed, nothing sent');
});

test('an update that leaves the accepted view as it was sends nothing', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	const { clock, frames } = feedOf(ydoc);
	ydoc.transact(() => ydoc.getXmlFragment(EDITOR_FIELD).get(0).get(0).insert(3, ' more', insertMark('s_000000000001')), personOrigin('u1'));
	clock.tick(500);
	assert.equal(frames.length, 1);
	assert.deepEqual(frames[0].blocks, []);
	assert.equal(frames[0].suggestions[0].id, 's_000000000001');
});

test('origin names who caused the batch: person, self, agent and restore', () => {
	assert.deepEqual(classifyOrigin(personOrigin('u1'), SESSION), { kind: 'person', userId: 'u1' });
	assert.deepEqual(classifyOrigin(`agent:${SESSION}`, SESSION), { kind: 'self', userId: null });
	assert.deepEqual(classifyOrigin('agent:other', SESSION), { kind: 'agent', userId: null });
	assert.deepEqual(classifyOrigin('restore', SESSION), { kind: 'restore', userId: null });

	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	const { clock, frames } = feedOf(ydoc);
	insertText(ydoc, 0, 0, 'x', personOrigin('u1'));
	insertText(ydoc, 0, 0, 'y', `agent:${SESSION}`);
	clock.tick(250);
	assert.deepEqual(frames[0].origin, ['person', 'self']);

	insertText(ydoc, 0, 0, 'z', 'agent:other');
	clock.tick(250);
	assert.deepEqual(frames[1].origin, ['agent']);

	insertText(ydoc, 0, 0, 'w', 'restore');
	clock.tick(250);
	assert.deepEqual(frames[2].origin, ['restore']);
});

test('over the buffer limit the queued changes are dropped and a fresh snapshot follows with the next seq', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	let buffered = 5000;
	const { clock, frames } = feedOf(ydoc, { bufferedBytes: () => buffered });

	insertText(ydoc, 0, 3, 'a', personOrigin('u1'));
	clock.tick(250);
	insertText(ydoc, 0, 4, 'b', personOrigin('u1'));
	clock.tick(1000);
	assert.equal(frames.length, 0, 'nothing is queued on top of a backed-up socket');

	buffered = 0;
	clock.tick(250);
	assert.equal(frames.length, 1);
	assert.equal(frames[0].type, 'snapshot');
	assert.equal(frames[0].seq, 1);
	assert.equal(frames[0].blocks[0].text, 'oneab');

	insertText(ydoc, 0, 5, 'c', personOrigin('u1'));
	clock.tick(250);
	assert.equal(frames[1].type, 'changes');
	assert.equal(frames[1].seq, 2);
});

test('stop ends the feed', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'one'));
	const { clock, frames, feed } = feedOf(ydoc);
	insertText(ydoc, 0, 0, 'x', personOrigin('u1'));
	feed.stop();
	insertText(ydoc, 0, 0, 'y', personOrigin('u1'));
	clock.tick(1000);
	assert.equal(frames.length, 0);
});

/** A doc with one session's replace (`s1`, in p1), an inserted block (`s2`) and a deleted block (`s3`). */
function suggestedDoc() {
	const proposed = (op, id, ...children) => element('proposedBlock', {
		blockId: `pb${id}`, op, streaming: false, id, source: 'agent', authorId: 'agent-1', requestId: 'req-1'
	}, children);
	return ydocWith(
		paragraph('p00000000001', 'Keep ', text('new', insertMark('s1')), text('old', deleteMark('s1')), ' end'),
		proposed('insert', 's2', paragraph('p00000000002', 'added')),
		proposed('delete', 's3', paragraph('p00000000003', 'removed'))
	);
}

/** A watcher whose reports are kept as `suggestion` frames (`frames`) and as given (`decisions`). */
function watcherOf(ydoc) {
	const clock = fakeClock();
	const frames = [];
	const decisions = [];
	const watcher = new DecisionWatcher({
		document: ydoc,
		record: { id: SESSION, requestId: 'req-1', actedFor: 'user-a' },
		report: (decision) => {
			decisions.push(decision);
			frames.push({ type: 'suggestion', id: decision.id, state: decision.state, by: decision.by });
		},
		editWindowMs: 1000,
		timers: clock.timers
	});
	watcher.start();
	return { clock, frames, decisions, watcher };
}

/** Applies what the editor does for an accept or reject of the replace `s1`, as one transaction. */
function decideReplace(ydoc, accept, origin) {
	ydoc.transact(() => {
		const xmlText = ydoc.getXmlFragment(EDITOR_FIELD).get(0).get(0);
		const keepInsert = accept;
		// Runs: "Keep ", "new" (insert), "old" (delete), " end".
		xmlText.delete(keepInsert ? 8 : 5, 3);
		if (keepInsert) {
			xmlText.format(5, 3, { suggestionInsert: null });
		} else {
			xmlText.format(5, 3, { suggestionDelete: null });
		}
	}, origin);
}

test('a person accepting a replace is detected: the insert stays, the delete goes; reported once the edit window passes', () => {
	const ydoc = suggestedDoc();
	const { clock, frames } = watcherOf(ydoc);
	decideReplace(ydoc, true, personOrigin('user-b'));
	assert.deepEqual(frames, []);
	clock.tick(1000);
	assert.deepEqual(frames, [{ type: 'suggestion', id: 's1', state: 'accepted', by: 'user-b' }]);
});

test('an implicit accept (the same connection edits the accepted text next) is edited, with the person\'s token', () => {
	const ydoc = suggestedDoc();
	const { frames, decisions } = watcherOf(ydoc);
	const editor = { context: { userId: 'user-b', token: 'tok-b' } };
	decideReplace(ydoc, true, editor);
	insertText(ydoc, 0, 8, '!', editor);
	assert.deepEqual(frames, [{ type: 'suggestion', id: 's1', state: 'edited', by: 'user-b' }]);
	assert.equal(decisions[0].token, 'tok-b');
	assert.equal(decisions[0].connection, editor);
});

test('an accept stays accepted when the connection\'s next update is elsewhere; other connections do not settle it', () => {
	const ydoc = ydocWith(
		paragraph('p00000000001', 'Keep ', text('new', insertMark('s1')), ' end'),
		paragraph('p00000000009', 'other')
	);
	const { frames } = watcherOf(ydoc);
	const editor = { context: { userId: 'user-b', token: 'tok-b' } };
	ydoc.transact(() => ydoc.getXmlFragment(EDITOR_FIELD).get(0).get(0).format(5, 3, { suggestionInsert: null }), editor);
	insertText(ydoc, 0, 0, 'x', personOrigin('user-c'));
	assert.deepEqual(frames, []);
	insertText(ydoc, 1, 0, 'y', editor);
	assert.deepEqual(frames, [{ type: 'suggestion', id: 's1', state: 'accepted', by: 'user-b' }]);
});

test('stopping the watcher reports a held accept as accepted', () => {
	const ydoc = suggestedDoc();
	const { frames, watcher } = watcherOf(ydoc);
	decideReplace(ydoc, true, personOrigin('user-b'));
	watcher.stop();
	assert.deepEqual(frames, [{ type: 'suggestion', id: 's1', state: 'accepted', by: 'user-b' }]);
});

test('a person rejecting a replace is detected: the delete stays, the insert goes', () => {
	const ydoc = suggestedDoc();
	const { frames } = watcherOf(ydoc);
	decideReplace(ydoc, false, personOrigin('user-b'));
	assert.deepEqual(frames, [{ type: 'suggestion', id: 's1', state: 'rejected', by: 'user-b' }]);
});

/** Replaces a top-level proposed block by its children (accept an insert, reject a delete) or removes it. */
function resolveBlock(ydoc, index, unwrap, origin) {
	ydoc.transact(() => {
		const fragment = ydoc.getXmlFragment(EDITOR_FIELD);
		const wrapper = fragment.get(index);
		const children = unwrap ? wrapper.toArray().map((child) => child.clone()) : [];
		fragment.delete(index, 1);
		if (children.length > 0) {
			fragment.insert(index, children);
		}
	}, origin);
}

test('proposed blocks: an unwrapped insert is accepted, a removed one rejected; a removed delete is accepted, an unwrapped one rejected', () => {
	const ydoc = suggestedDoc();
	const { frames } = watcherOf(ydoc);
	resolveBlock(ydoc, 2, true, personOrigin('user-b'));
	resolveBlock(ydoc, 1, false, personOrigin('user-c'));
	assert.deepEqual(frames, [
		{ type: 'suggestion', id: 's3', state: 'rejected', by: 'user-b' },
		{ type: 'suggestion', id: 's2', state: 'rejected', by: 'user-c' }
	]);

	const other = suggestedDoc();
	const second = watcherOf(other);
	resolveBlock(other, 2, false, personOrigin('user-b'));
	resolveBlock(other, 1, true, personOrigin('user-b'));
	second.clock.tick(1000);
	assert.deepEqual(second.frames.map(({ id, state }) => [id, state]), [['s3', 'accepted'], ['s2', 'accepted']]);
});

test('removals by the session itself expire, with no token; another session decides nothing; a restore rejects for the requester', () => {
	const removed = suggestedDoc();
	const own = watcherOf(removed);
	resolveBlock(removed, 1, false, `agent:${SESSION}`);
	assert.deepEqual(own.frames, [{ type: 'suggestion', id: 's2', state: 'expired', by: null }]);
	assert.equal(own.decisions[0].token, null);

	const ydoc = suggestedDoc();
	const { frames } = watcherOf(ydoc);
	resolveBlock(ydoc, 2, false, 'agent:other-session');
	assert.deepEqual(frames, []);

	ydoc.transact(() => ydoc.getXmlFragment(EDITOR_FIELD).delete(0, 2), 'restore');
	assert.deepEqual(frames.map(({ id, state, by }) => [id, state, by]), [['s1', 'rejected', 'user-a'], ['s2', 'rejected', 'user-a']]);
});
