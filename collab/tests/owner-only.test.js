const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const { EDITOR_FIELD, editorJson } = require('deltos');
const { OwnerOnlyGuard, guardOwnerOnly, ownerOnlySuggestions, refusedIds } = require('../src/intents/owner-only-guard');
const { DecisionWatcher } = require('../src/intents/decision-watcher');
const { agentAttribution } = require('../src/intents/attribution');
const { createHelloCheck } = require('../src/intents/hello-check');
const { SessionRegistry } = require('../src/intents/session-registry');
const { element, text, ydocWith } = require('./support/ydoc-builder');

const OWNER = 'user-a';
const OTHER = 'user-b';
const paragraph = (blockId, ...runs) => element('paragraph', { blockId }, runs);
const attrs = (id, ownerOnly) => ({ id, source: 'agent', authorId: 'agent-1', actedFor: OWNER, requestId: 'req-1', ...(ownerOnly ? { ownerOnly: true } : {}) });
const insertMark = (id, ownerOnly = true) => ({ suggestionInsert: attrs(id, ownerOnly) });

/** A person's connection, as Hocuspocus uses it for the transaction origin. */
function connection(userId) {
	const sent = [];
	return { sent, context: { userId, token: `tok-${userId}` }, sendStateless: (message) => sent.push(JSON.parse(message)) };
}

function quietLogger() {
	const lines = [];
	return { lines, info: (line) => lines.push(line), error: (line) => lines.push(line) };
}

/** "Keep " then "new" marked as an insert suggestion `s1`, then " end". */
function sampleDoc({ ownerOnly = true } = {}) {
	return ydocWith(paragraph('p00000000001', 'Keep ', text('new', insertMark('s1', ownerOnly)), ' end'));
}

function paragraphText(ydoc) {
	return ydoc.getXmlFragment(EDITOR_FIELD).get(0).get(0);
}

/** What the editor does to accept `s1`: remove the mark, in one transaction. */
function accept(ydoc, origin) {
	ydoc.transact(() => paragraphText(ydoc).format(5, 3, { suggestionInsert: null }), origin);
}

/** What the editor does to reject `s1`: delete the marked text, in one transaction. */
function reject(ydoc, origin) {
	ydoc.transact(() => paragraphText(ydoc).delete(5, 3), origin);
}

function plainText(ydoc) {
	return editorJson(ydoc).content[0].content.map((node) => node.text).join('');
}

function guarded(ydoc) {
	const logger = quietLogger();
	new OwnerOnlyGuard({ document: ydoc, logger }).start();
	return logger;
}

function watching(ydoc, record) {
	const decisions = [];
	const watcher = new DecisionWatcher({
		document: ydoc,
		record: { id: 'sess-1', requestId: 'req-1', actedFor: OWNER, ...record },
		report: (decision) => decisions.push([decision.id, decision.state, decision.by]),
		editWindowMs: 0,
		timers: { setTimeout: (fn) => { fn(); return 1; }, clearTimeout: () => {} }
	});
	watcher.start();
	return decisions;
}

test('ownerOnlySuggestions lists owner-only marks and proposed blocks with the user they were made for', () => {
	const block = element('proposedBlock', { blockId: 'b00000000001', op: 'insert', streaming: false, ...attrs('s2', true) }, [paragraph('p00000000009', 'Added')]);
	const ydoc = ydocWith(paragraph('p00000000001', text('x', insertMark('s1')), text('y', insertMark('s3', false))), block);
	assert.deepEqual([...ownerOnlySuggestions(editorJson(ydoc))], [['s1', OWNER], ['s2', OWNER]]);
});

test('refusedIds names the removed ids made for someone else', () => {
	const before = new Map([['s1', OWNER], ['s2', OTHER], ['s3', OWNER]]);
	assert.deepEqual(refusedIds(before, new Map([['s3', OWNER]]), OTHER), ['s1']);
	assert.deepEqual(refusedIds(before, new Map(), OWNER), ['s2']);
});

test('the owner accepts or rejects an owner-only suggestion as today, and the outcome is recorded', () => {
	for (const [decide, state, expected] of [[accept, 'accepted', 'Keep new end'], [reject, 'rejected', 'Keep  end']]) {
		const ydoc = sampleDoc();
		guarded(ydoc);
		const decisions = watching(ydoc, { ownerOnly: true });
		const owner = connection(OWNER);
		decide(ydoc, owner);
		assert.equal(plainText(ydoc), expected);
		assert.deepEqual(ownerOnlySuggestions(editorJson(ydoc)).size, 0);
		assert.deepEqual(owner.sent, []);
		assert.deepEqual(decisions, [['s1', state, OWNER]]);
	}
});

test('another writer\'s accept or reject is undone, refused to that connection and not recorded', () => {
	for (const decide of [accept, reject]) {
		const ydoc = sampleDoc();
		guarded(ydoc);
		const decisions = watching(ydoc, { ownerOnly: true });
		const other = connection(OTHER);
		const before = editorJson(ydoc);
		decide(ydoc, other);
		assert.deepEqual(editorJson(ydoc), before, 'the doc is as before the update');
		assert.deepEqual(other.sent, [{ type: 'suggestion.refused', id: 's1' }]);
		assert.deepEqual(decisions, []);
		// The owner can still decide it afterwards.
		accept(ydoc, connection(OWNER));
		assert.deepEqual(decisions, [['s1', 'accepted', OWNER]]);
	}
});

test('the undo reaches the other writer\'s replica, so it converges with the server', () => {
	const server = sampleDoc();
	guarded(server);
	const replica = new Y.Doc();
	Y.applyUpdate(replica, Y.encodeStateAsUpdate(server));
	replica.transact(() => paragraphText(replica).delete(5, 3));
	Y.applyUpdate(server, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(server)), connection(OTHER));
	Y.applyUpdate(replica, Y.encodeStateAsUpdate(server, Y.encodeStateVector(replica)));
	assert.equal(plainText(replica), 'Keep new end');
	assert.deepEqual([...ownerOnlySuggestions(editorJson(replica)).keys()], ['s1']);
});

test('deleting the text around an owner-only suggestion is undone too', () => {
	const ydoc = sampleDoc();
	guarded(ydoc);
	const other = connection(OTHER);
	ydoc.transact(() => paragraphText(ydoc).delete(0, 12), other);
	assert.equal(plainText(ydoc), 'Keep new end');
	assert.deepEqual(other.sent, [{ type: 'suggestion.refused', id: 's1' }]);
});

test('another writer\'s edits that keep the suggestion stand', () => {
	const ydoc = sampleDoc();
	guarded(ydoc);
	const other = connection(OTHER);
	ydoc.transact(() => paragraphText(ydoc).insert(12, '!'), other);
	assert.equal(plainText(ydoc), 'Keep new end!');
	assert.deepEqual(other.sent, []);
});

test('asked suggestions (no ownerOnly) are still decidable by any writer', () => {
	const ydoc = sampleDoc({ ownerOnly: false });
	guarded(ydoc);
	const decisions = watching(ydoc, { ownerOnly: false });
	const other = connection(OTHER);
	reject(ydoc, other);
	assert.equal(plainText(ydoc), 'Keep  end');
	assert.deepEqual(other.sent, []);
	assert.deepEqual(decisions, [['s1', 'rejected', OTHER]]);
});

test('server-side removals (the session, a restore) are not undone', () => {
	const ydoc = sampleDoc();
	guarded(ydoc);
	ydoc.transact(() => paragraphText(ydoc).delete(5, 3), 'agent:sess-1');
	assert.equal(plainText(ydoc), 'Keep  end');
});

test('an owner-only suggestion an agent adds after load is guarded', () => {
	const ydoc = ydocWith(paragraph('p00000000001', 'Keep end'));
	guarded(ydoc);
	ydoc.transact(() => paragraphText(ydoc).insert(5, 'new ', insertMark('s1')), 'agent:sess-1');
	const other = connection(OTHER);
	ydoc.transact(() => paragraphText(ydoc).delete(5, 4), other);
	assert.equal(plainText(ydoc), 'Keep new end');
	assert.deepEqual(other.sent, [{ type: 'suggestion.refused', id: 's1' }]);
});

test('guardOwnerOnly guards a doc once', () => {
	const ydoc = sampleDoc();
	guardOwnerOnly(ydoc, quietLogger());
	guardOwnerOnly(ydoc, quietLogger());
	const other = connection(OTHER);
	reject(ydoc, other);
	assert.equal(plainText(ydoc), 'Keep new end');
	assert.equal(other.sent.length, 1);
});

test('a proactive session marks its suggestions and notes ownerOnly; an asked session does not', () => {
	const now = new Date('2026-12-11T10:00:00.000Z');
	const session = { userId: 'agent-1', actedFor: OWNER, requestId: 'req-1' };
	assert.equal(agentAttribution({ id: 's1', session: { ...session, ownerOnly: true }, now }).ownerOnly, true);
	assert.equal('ownerOnly' in agentAttribution({ id: 's1', session, now }), false);
	assert.equal('ownerOnly' in agentAttribution({ id: 's1', session: { ...session, ownerOnly: false }, now }), false);
});

test('the hello check reads the Docassist kind: proactive is owner-only, asked is not', async () => {
	for (const [kind, ownerOnly] of [['proactive', true], ['ask', false], [null, false]]) {
		const gaia = {
			getMe: async () => ({ data: { id: 'agent-1', attributes: {} }, included: [] }),
			getDoc: async () => ({ data: { id: 'd1', attributes: { projectId: 'p1', locked: false } } }),
			getAssist: async () => ({ id: 'req-1', docId: 'd1', agentUserId: 'agent-1', requestedBy: OWNER, kind, status: 'running', finished: false })
		};
		const check = createHelloCheck({ gaia });
		const identity = await check({ token: 't', docId: 'd1', requestId: 'req-1' });
		assert.equal(identity.ownerOnly, ownerOnly, String(kind));
	}
});

test('the session record keeps ownerOnly', () => {
	const registry = new SessionRegistry({ sessionsPerDoc: 2 });
	const record = registry.reserve({ documentName: 'doc:d1', requestId: 'req-1', userId: 'agent-1', actedFor: OWNER, ownerOnly: true });
	assert.equal(record.ownerOnly, true);
	assert.equal(registry.reserve({ documentName: 'doc:d1', requestId: 'req-2', userId: 'agent-1', actedFor: OWNER }).ownerOnly, false);
});
