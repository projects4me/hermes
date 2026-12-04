const test = require('node:test');
const assert = require('node:assert/strict');
const { EDITOR_FIELD, editorJson } = require('deltos');
const { buildDocView } = require('../src/intents/doc-view');
const { LeaseBook } = require('../src/intents/lease-book');
const { SessionWork } = require('../src/intents/session-work');
const { createLeaseHandler, createLeaseReleaseHandler } = require('../src/intents/handlers/lease');
const {
	createStreamStartHandler, createStreamUpdateHandler, createStreamEndHandler, createStreamCancelHandler
} = require('../src/intents/handlers/stream');
const { createProposeHandler } = require('../src/intents/handlers/propose');
const { createNoteHandler } = require('../src/intents/handlers/note');
const { RESTORE_ORIGIN } = require('../src/fragment-restore');
const { element, text, ydocWith } = require('./support/ydoc-builder');

const SESSION_A = Object.freeze({ id: 'sess-a', documentName: 'doc:doc-1', requestId: 'req-a', userId: 'agent-1', actedFor: 'user-a' });
const SESSION_B = Object.freeze({ id: 'sess-b', documentName: 'doc:doc-1', requestId: 'req-b', userId: 'agent-2', actedFor: 'user-a' });
const LIMITS = {
	maxChangesPerPropose: 50, maxOpenSuggestions: 20, maxOpenNotes: 100, maxOpenStreams: 2, maxLeases: 5, leaseEdits: 5, streamApplyMs: 100
};

const paragraph = (blockId, ...runs) => element('paragraph', { blockId }, runs);
const personOrigin = (userId) => ({ context: { userId } });
const newParagraph = (content) => ({ type: 'paragraph', content: [{ type: 'text', text: content }] });
const insertMark = (id) => ({ suggestionInsert: { id, source: 'agent', authorId: 'agent-9', requestId: 'req-z' } });

/** A clock the test moves by hand; timers fire when `tick` passes them. */
function fakeClock() {
	let now = 1000;
	let nextId = 1;
	const pending = new Map();
	return {
		timers: {
			now: () => now,
			setTimer: (fn, wait) => { const id = nextId++; pending.set(id, { fn, at: now + wait }); return id; },
			clearTimer: (id) => pending.delete(id)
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

/** A doc, the shared lease book, and one session's work, handlers and frames per session. */
function setup(...blocks) {
	const ydoc = ydocWith(...(blocks.length ? blocks : [paragraph('p00000000001', 'One'), paragraph('p00000000002', 'Two'), paragraph('p00000000003', 'Three')]));
	const leases = new LeaseBook();
	const clock = fakeClock();
	const options = { view: buildDocView, hasConnectedWriter: () => true, leases, limits: LIMITS, now: () => new Date('2026-12-04T10:00:00Z') };
	const handlers = {
		lease: createLeaseHandler(options),
		'lease.release': createLeaseReleaseHandler(),
		'stream.start': createStreamStartHandler(options),
		'stream.update': createStreamUpdateHandler(),
		'stream.end': createStreamEndHandler(),
		'stream.cancel': createStreamCancelHandler(),
		propose: createProposeHandler(options),
		note: createNoteHandler(options)
	};
	const sessions = new Map();
	const sessionOf = (record) => {
		if (!sessions.has(record.id)) {
			const frames = [];
			const work = new SessionWork({
				record, document: ydoc, leases, limits: LIMITS, send: (frame) => frames.push(JSON.parse(frame)), streamTimers: clock.timers
			});
			work.start();
			sessions.set(record.id, { frames, work });
		}
		return sessions.get(record.id);
	};
	/** Runs a message as `record`: `{ok}`, `{code, details}`, or `{deferred}` with the replies sent later. */
	const send = (record, message) => {
		const { work } = sessionOf(record);
		const replies = [];
		let deferred = false;
		const control = {
			endAfterReply: () => {},
			defer: () => {
				deferred = true;
				return { ok: (fields) => replies.push({ ok: fields }), error: (error) => replies.push({ code: error.code }) };
			}
		};
		try {
			const ok = handlers[message.type]({ session: record, document: ydoc, message, control, work });
			return deferred ? { deferred: replies } : { ok };
		} catch (error) {
			return { code: error.code, details: error.details };
		}
	};
	return { ydoc, leases, clock, send, sessionOf };
}

function readSetOf(ydoc, ...blockIds) {
	return buildDocView(ydoc).blocks
		.filter((block) => blockIds.length === 0 || blockIds.includes(block.blockId))
		.map(({ blockId, hash }) => ({ blockId, hash }));
}

function lease(env, record, ...blockIds) {
	return env.send(record, { type: 'lease', ref: 'l', readSet: readSetOf(env.ydoc), blockIds });
}

function topBlock(ydoc, index) {
	return ydoc.getXmlFragment(EDITOR_FIELD).get(index);
}

function typeInto(ydoc, index, content, origin) {
	ydoc.transact(() => topBlock(ydoc, index).get(0).insert(0, content), origin);
}

function deleteTop(ydoc, index, origin) {
	ydoc.transact(() => ydoc.getXmlFragment(EDITOR_FIELD).delete(index, 1), origin);
}

function leaseEnded(env, record) {
	return env.sessionOf(record).frames.filter((frame) => frame.type === 'lease.ended');
}

// --- leases ---

test('a lease is granted with editsLeft and refuses other agent sessions\' writes on its blocks, never its own', () => {
	const env = setup();
	const { ok } = lease(env, SESSION_A, 'p00000000001', 'p00000000002');
	assert.equal(typeof ok.leaseId, 'string');
	assert.equal(ok.editsLeft, 5);

	const other = lease(env, SESSION_B, 'p00000000002');
	assert.equal(other.code, 'lease_conflict');
	assert.deepEqual(other.details, { heldBy: 'sess-a', blockId: 'p00000000002' });
	const proposed = env.send(SESSION_B, {
		type: 'propose', ref: 'p', readSet: readSetOf(env.ydoc), changes: [{ op: 'replaceText', blockId: 'p00000000001', from: 0, to: 1, text: 'X' }]
	});
	assert.equal(proposed.code, 'lease_conflict');
	const noted = env.send(SESSION_B, { type: 'note', ref: 'n', readSet: readSetOf(env.ydoc), blockId: 'p00000000002', text: 'Hm' });
	assert.equal(noted.code, 'lease_conflict');
	assert.ok(env.send(SESSION_B, { type: 'note', ref: 'n', readSet: readSetOf(env.ydoc), blockId: 'p00000000003', text: 'Hm' }).ok, 'outside the region');
	assert.ok(env.send(SESSION_A, { type: 'note', ref: 'n', readSet: readSetOf(env.ydoc), blockId: 'p00000000001', text: 'Hm' }).ok, 'its own region');
});

test('lease checks run in the order of §1.4: target in read set, fresh read set, then lease conflict, then the limit', () => {
	const env = setup();
	assert.equal(env.send(SESSION_A, { type: 'lease', ref: 'l', readSet: readSetOf(env.ydoc, 'p00000000001'), blockIds: ['p00000000002'] }).code, 'bad_message');
	const stale = readSetOf(env.ydoc);
	typeInto(env.ydoc, 0, 'x', personOrigin('u1'));
	assert.equal(env.send(SESSION_A, { type: 'lease', ref: 'l', readSet: stale, blockIds: ['p00000000001'] }).code, 'stale');
	for (let index = 0; index < 5; index++) {
		assert.ok(lease(env, SESSION_A, 'p00000000003').ok);
	}
	const sixth = lease(env, SESSION_A, 'p00000000003');
	assert.equal(sixth.code, 'too_many_pending');
});

test('a person\'s edit inside the region counts one; outside, agent and restore edits do not; one update counts once', () => {
	const env = setup();
	const { leaseId } = lease(env, SESSION_A, 'p00000000001', 'p00000000002').ok;
	const editsLeft = () => env.leases.get(leaseId).editsLeft;

	typeInto(env.ydoc, 2, 'x', personOrigin('u1'));
	assert.equal(editsLeft(), 5, 'outside the region');
	typeInto(env.ydoc, 0, 'x', 'agent:sess-b');
	assert.equal(editsLeft(), 5, 'an agent edit');
	typeInto(env.ydoc, 0, 'x', personOrigin('u1'));
	assert.equal(editsLeft(), 4, 'inside the region');
	env.ydoc.transact(() => {
		topBlock(env.ydoc, 0).get(0).insert(0, 'a');
		topBlock(env.ydoc, 1).get(0).insert(0, 'b');
	}, personOrigin('u1'));
	assert.equal(editsLeft(), 3, 'two leased blocks in one update count once');
});

test('a suggestion decision in the region is not an edit', () => {
	const env = setup(paragraph('p00000000001', 'One', text('X', insertMark('s_000000000001'))), paragraph('p00000000002', 'Two'));
	const { leaseId } = lease(env, SESSION_A, 'p00000000001').ok;
	// The person accepts: the mark goes, the text stays and joins the accepted view.
	env.ydoc.transact(() => topBlock(env.ydoc, 0).get(0).format(3, 1, { suggestionInsert: null }), personOrigin('u1'));
	assert.equal(editsLeft(env, leaseId), 5);
});

function editsLeft(env, leaseId) {
	return env.leases.get(leaseId).editsLeft;
}

test('the lease ends after COLLAB_LEASE_EDITS person edits, with lease.ended edits', () => {
	const env = setup();
	const { leaseId } = lease(env, SESSION_A, 'p00000000001').ok;
	for (let edit = 0; edit < 4; edit++) {
		typeInto(env.ydoc, 0, 'x', personOrigin('u1'));
	}
	assert.equal(leaseEnded(env, SESSION_A).length, 0);
	typeInto(env.ydoc, 0, 'x', personOrigin('u1'));
	assert.deepEqual(leaseEnded(env, SESSION_A), [{ type: 'lease.ended', leaseId, reason: 'edits' }]);
	assert.equal(env.leases.get(leaseId), null);
	assert.ok(lease(env, SESSION_B, 'p00000000001').ok, 'the region is free again');
});

test('lease.release ends the lease with released; an unknown or another session\'s lease is not_found', () => {
	const env = setup();
	const { leaseId } = lease(env, SESSION_A, 'p00000000001').ok;
	assert.equal(env.send(SESSION_B, { type: 'lease.release', ref: 'r', leaseId }).code, 'not_found');
	assert.deepEqual(env.send(SESSION_A, { type: 'lease.release', ref: 'r', leaseId }).ok, {});
	assert.deepEqual(leaseEnded(env, SESSION_A), [{ type: 'lease.ended', leaseId, reason: 'released' }]);
	assert.equal(env.send(SESSION_A, { type: 'lease.release', ref: 'r', leaseId }).code, 'not_found');
});

test('the lease ends with deleted when every leased block is deleted, not before', () => {
	const env = setup();
	const { leaseId } = lease(env, SESSION_A, 'p00000000001', 'p00000000002').ok;
	deleteTop(env.ydoc, 0, personOrigin('u1'));
	assert.equal(leaseEnded(env, SESSION_A).length, 0);
	assert.equal(editsLeft(env, leaseId), 4, 'deleting one leased block is an edit');
	deleteTop(env.ydoc, 0, personOrigin('u1'));
	assert.deepEqual(leaseEnded(env, SESSION_A), [{ type: 'lease.ended', leaseId, reason: 'deleted' }]);
});

test('the lease ends with restored when a restore removes a leased block', () => {
	const env = setup();
	const { leaseId } = lease(env, SESSION_A, 'p00000000001', 'p00000000002').ok;
	deleteTop(env.ydoc, 0, RESTORE_ORIGIN);
	assert.deepEqual(leaseEnded(env, SESSION_A), [{ type: 'lease.ended', leaseId, reason: 'restored' }]);
});

test('the session\'s end ends its leases with stopped and frees the region', () => {
	const env = setup();
	const { leaseId } = lease(env, SESSION_A, 'p00000000001').ok;
	env.sessionOf(SESSION_A).work.end();
	assert.deepEqual(leaseEnded(env, SESSION_A), [{ type: 'lease.ended', leaseId, reason: 'stopped' }]);
	assert.ok(lease(env, SESSION_B, 'p00000000001').ok);
	typeInto(env.ydoc, 0, 'x', personOrigin('u1'));
	assert.equal(leaseEnded(env, SESSION_A).length, 1, 'no frame after the end');
});

// --- streams ---

function startStream(env, record = SESSION_A, streamId = 'w1', after = 'p00000000001') {
	return env.send(record, { type: 'stream.start', ref: 's', streamId, readSet: readSetOf(env.ydoc), after, reason: 'Fields table' });
}

function proposedBlocks(ydoc) {
	return editorJson(ydoc).content.filter((node) => node.type === 'proposedBlock');
}

function proposedTexts(ydoc) {
	return proposedBlocks(ydoc).map((node) => node.content.map((child) => child.content?.[0]?.text ?? ''));
}

test('stream.start inserts an empty streaming proposed block after `after` and leases it', () => {
	const env = setup();
	const { ok } = startStream(env);
	assert.match(ok.suggestionIds[0], /^s_[0-9a-z]{12}$/);
	const [block] = proposedBlocks(env.ydoc);
	assert.deepEqual(editorJson(env.ydoc).content[1], block, 'right after the anchor');
	assert.deepEqual([block.attrs.blockId, block.attrs.op, block.attrs.streaming, block.attrs.reason], [ok.blockIds[0], 'insert', true, 'Fields table']);
	assert.deepEqual(env.leases.get(ok.leaseId).blockIds, ok.blockIds);
	assert.equal(startStream(env, SESSION_A, 'w1').code, 'bad_message', 'a stream id is used once');
});

test('at most 2 open streams per session; the anchor obeys other sessions\' leases', () => {
	const env = setup();
	assert.ok(startStream(env, SESSION_A, 'w1').ok);
	assert.ok(startStream(env, SESSION_A, 'w2', 'p00000000002').ok);
	assert.equal(startStream(env, SESSION_A, 'w3', 'p00000000003').code, 'too_many_pending');
	assert.equal(startStream(env, SESSION_B, 'w1', 'p00000000001').ok !== undefined, true, 'the anchor itself is not leased');
	lease(env, SESSION_A, 'p00000000003');
	assert.equal(startStream(env, SESSION_B, 'w2', 'p00000000003').code, 'lease_conflict');
});

test('stream.update replaces the content; updates faster than COLLAB_STREAM_APPLY_MS are coalesced to the latest', () => {
	const env = setup();
	startStream(env);
	env.clock.tick(100);
	const first = env.send(SESSION_A, { type: 'stream.update', ref: 'u1', streamId: 'w1', content: [newParagraph('Na')] });
	assert.deepEqual(first.deferred, [{ ok: {} }], 'applied at once');
	assert.deepEqual(proposedTexts(env.ydoc), [['Na']]);

	env.clock.tick(30);
	const second = env.send(SESSION_A, { type: 'stream.update', ref: 'u2', streamId: 'w1', content: [newParagraph('Nam')] });
	const third = env.send(SESSION_A, { type: 'stream.update', ref: 'u3', streamId: 'w1', content: [newParagraph('Name'), newParagraph('Type')] });
	assert.deepEqual(second.deferred, [{ ok: { coalesced: true } }]);
	assert.deepEqual(third.deferred, [], 'waits for the interval');
	assert.deepEqual(proposedTexts(env.ydoc), [['Na']]);
	env.clock.tick(70);
	assert.deepEqual(third.deferred, [{ ok: {} }]);
	assert.deepEqual(proposedTexts(env.ydoc), [['Name', 'Type']]);
	assert.equal(proposedBlocks(env.ydoc)[0].attrs.streaming, true);
});

test('stream content is checked against the schema; an unknown stream is not_found', () => {
	const env = setup();
	startStream(env);
	env.clock.tick(100);
	assert.equal(env.send(SESSION_A, { type: 'stream.update', ref: 'u', streamId: 'w1', content: [{ type: 'proposedBlock' }] }).code, 'invalid_content');
	assert.equal(env.send(SESSION_A, { type: 'stream.update', ref: 'u', streamId: 'nope', content: [] }).code, 'not_found');
});

test('stream.end writes the final content with streaming false and frees the lease', () => {
	const env = setup();
	const { leaseId } = startStream(env).ok;
	const end = env.send(SESSION_A, { type: 'stream.end', ref: 'e', streamId: 'w1', content: [newParagraph('Final')] });
	assert.deepEqual(end.ok, { removed: false });
	const [block] = proposedBlocks(env.ydoc);
	assert.equal(block.attrs.streaming, false);
	assert.deepEqual(proposedTexts(env.ydoc), [['Final']]);
	assert.equal(env.leases.get(leaseId), null);
	assert.equal(leaseEnded(env, SESSION_A).length, 0);
	assert.equal(env.send(SESSION_A, { type: 'stream.update', ref: 'u', streamId: 'w1', content: [] }).code, 'not_found');
});

test('stream.end without content keeps the waiting update; a coalesced one is answered when end brings content', () => {
	const env = setup();
	startStream(env);
	const waiting = env.send(SESSION_A, { type: 'stream.update', ref: 'u', streamId: 'w1', content: [newParagraph('Kept')] });
	assert.deepEqual(waiting.deferred, []);
	assert.deepEqual(env.send(SESSION_A, { type: 'stream.end', ref: 'e', streamId: 'w1' }).ok, { removed: false });
	assert.deepEqual(waiting.deferred, [{ ok: {} }]);
	assert.deepEqual(proposedTexts(env.ydoc), [['Kept']]);

	startStream(env, SESSION_A, 'w2', 'p00000000002');
	const skipped = env.send(SESSION_A, { type: 'stream.update', ref: 'u2', streamId: 'w2', content: [newParagraph('Draft')] });
	env.send(SESSION_A, { type: 'stream.end', ref: 'e2', streamId: 'w2', content: [newParagraph('Done')] });
	assert.deepEqual(skipped.deferred, [{ ok: { coalesced: true } }]);
	assert.deepEqual(proposedTexts(env.ydoc), [['Kept'], ['Done']]);
});

test('a stream ended with empty content, or with none ever sent, is removed', () => {
	const env = setup();
	startStream(env, SESSION_A, 'w1');
	assert.deepEqual(env.send(SESSION_A, { type: 'stream.end', ref: 'e', streamId: 'w1', content: [] }).ok, { removed: true });
	startStream(env, SESSION_A, 'w2');
	assert.deepEqual(env.send(SESSION_A, { type: 'stream.end', ref: 'e', streamId: 'w2' }).ok, { removed: true });
	assert.equal(proposedBlocks(env.ydoc).length, 0);
	assert.equal(env.leases.ofSession('sess-a').length, 0);
});

test('stream.cancel removes the block and its lease, answers a waiting update not_found; later updates are not_found', () => {
	const env = setup();
	startStream(env);
	const waiting = env.send(SESSION_A, { type: 'stream.update', ref: 'u', streamId: 'w1', content: [newParagraph('Half')] });
	assert.deepEqual(env.send(SESSION_A, { type: 'stream.cancel', ref: 'c', streamId: 'w1' }).ok, {});
	assert.deepEqual(waiting.deferred, [{ code: 'not_found' }]);
	assert.equal(proposedBlocks(env.ydoc).length, 0);
	assert.equal(env.leases.ofSession('sess-a').length, 0);
	assert.equal(env.send(SESSION_A, { type: 'stream.cancel', ref: 'c2', streamId: 'w1' }).code, 'not_found');
	env.clock.tick(500);
	assert.equal(proposedBlocks(env.ydoc).length, 0, 'the waiting update is never written');
});

test('a person rejecting a streaming block ends its lease (deleted) and removes the stream', () => {
	const env = setup();
	const { leaseId } = startStream(env).ok;
	deleteTop(env.ydoc, 1, personOrigin('u1'));
	assert.deepEqual(leaseEnded(env, SESSION_A), [{ type: 'lease.ended', leaseId, reason: 'deleted' }]);
	env.clock.tick(100);
	assert.equal(env.send(SESSION_A, { type: 'stream.update', ref: 'u', streamId: 'w1', content: [] }).code, 'not_found');
});

test('a restore removing a streaming block ends its lease (restored) and removes the stream', () => {
	const env = setup();
	const { leaseId } = startStream(env).ok;
	deleteTop(env.ydoc, 1, RESTORE_ORIGIN);
	assert.deepEqual(leaseEnded(env, SESSION_A), [{ type: 'lease.ended', leaseId, reason: 'restored' }]);
	assert.equal(env.send(SESSION_A, { type: 'stream.end', ref: 'e', streamId: 'w1' }).code, 'not_found');
});

test('releasing a stream\'s lease leaves the stream open', () => {
	const env = setup();
	const { leaseId } = startStream(env).ok;
	env.send(SESSION_A, { type: 'lease.release', ref: 'r', leaseId });
	env.clock.tick(100);
	assert.deepEqual(env.send(SESSION_A, { type: 'stream.update', ref: 'u', streamId: 'w1', content: [newParagraph('Still')] }).deferred, [{ ok: {} }]);
});

test('the session\'s end removes its streams and ends their leases with stopped', () => {
	const env = setup();
	const { leaseId } = startStream(env).ok;
	env.sessionOf(SESSION_A).work.end();
	assert.equal(proposedBlocks(env.ydoc).length, 0);
	assert.deepEqual(leaseEnded(env, SESSION_A), [{ type: 'lease.ended', leaseId, reason: 'stopped' }]);
});

test('a stream whose block is gone without its lease ending frees the lease when an update finds it gone', () => {
	const env = setup();
	const { leaseId } = startStream(env).ok;
	env.sessionOf(SESSION_A).work.watcher.stop();
	deleteTop(env.ydoc, 1, personOrigin('u1'));
	env.clock.tick(100);
	assert.deepEqual(env.send(SESSION_A, { type: 'stream.update', ref: 'u', streamId: 'w1', content: [] }).code, 'not_found');
	assert.equal(env.leases.get(leaseId), null);
	assert.equal(leaseEnded(env, SESSION_A).length, 0);
});
