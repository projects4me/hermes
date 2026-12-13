const test = require('node:test');
const assert = require('node:assert/strict');
const { DecisionRecorder } = require('../src/intents/decision-recorder');
const { DecisionReporter } = require('../src/intents/decision-reporter');
const { RecentRejections } = require('../src/intents/recent-rejections');
const { createDecisionReasonHandler, MAX_REASON_LENGTH } = require('../src/handlers/decision-reason');
const { WriterTokens } = require('../src/writer-tokens');
const { GaiaError } = require('../src/gaia-client');

const DOC = 'doc:d1';
const RECORD = { documentName: DOC, requestId: 'req-1' };

/** A Gaia stub for decisions: `fail(status)` makes the next calls throw. */
function fakeGaia() {
	const calls = [];
	let failure = null;
	let next = 1;
	return {
		calls,
		fail(status) { failure = status; },
		async createDecision(token, attributes) {
			calls.push({ call: 'create', token, attributes });
			if (failure !== null) {
				throw new GaiaError(`gaia docassistdecision create answered ${failure}`, failure);
			}
			return `dec-${next++}`;
		},
		async addDecisionReason(token, id, reason) {
			calls.push({ call: 'reason', token, id, reason });
			if (failure !== null) {
				throw new GaiaError(`gaia docassistdecision update answered ${failure}`, failure);
			}
		}
	};
}

function fakeLogger() {
	const lines = [];
	return { lines, info: (line) => lines.push(line), error: (line) => lines.push(line) };
}

function setup({ writers = new WriterTokens(), now = () => 0 } = {}) {
	const gaia = fakeGaia();
	const logger = fakeLogger();
	const targets = { versionTarget: (name) => (name === DOC ? { docId: 'd1', projectId: 'p1', writers } : null) };
	const recorder = new DecisionRecorder({ gaia, targets, logger });
	const rejections = new RecentRejections({ now });
	const reporter = new DecisionReporter({ recorder, rejections });
	const frames = [];
	const send = (frame) => frames.push(JSON.parse(frame));
	return { gaia, logger, reporter, frames, send };
}

const editor = { context: { userId: 'user-b', token: 'tok-b' } };
const decision = (state, extra = {}) => ({ id: 's1', state, by: 'user-b', token: 'tok-b', connection: editor, ...extra });

test('each decision is sent to the agent and recorded once in Gaia with the deciding person\'s token', async () => {
	const { gaia, reporter, frames, send } = setup();
	for (const state of ['accepted', 'edited', 'rejected']) {
		await reporter.report({ record: RECORD, send, decision: decision(state, { id: `s-${state}` }) });
	}
	assert.deepEqual(frames.map(({ id, state, by }) => [id, state, by]), [
		['s-accepted', 'accepted', 'user-b'], ['s-edited', 'edited', 'user-b'], ['s-rejected', 'rejected', 'user-b']
	]);
	assert.deepEqual(gaia.calls, ['accepted', 'edited', 'rejected'].map((state) => ({
		call: 'create',
		token: 'tok-b',
		attributes: { docassistId: 'req-1', docId: 'd1', projectId: 'p1', suggestionId: `s-${state}`, outcome: state }
	})));
});

test('an expired suggestion is recorded with a connected writer\'s token', async () => {
	const writers = new WriterTokens();
	writers.add('socket-1', 'tok-w');
	const { gaia, reporter, frames, send } = setup({ writers });
	const id = await reporter.report({ record: RECORD, send, decision: { id: 's1', state: 'expired', by: null, token: null, connection: null } });
	assert.equal(id, 'dec-1');
	assert.deepEqual(frames, [{ type: 'suggestion', id: 's1', state: 'expired', by: null }]);
	assert.deepEqual(gaia.calls.map(({ token, attributes }) => [token, attributes.outcome]), [['tok-w', 'expired']]);
});

test('a duplicate is ignored and a Gaia failure is logged with ids and status only, never retried', async () => {
	const { gaia, logger, reporter, frames, send } = setup();
	gaia.fail(422);
	assert.equal(await reporter.report({ record: RECORD, send, decision: decision('accepted') }), null);
	gaia.fail(503);
	assert.equal(await reporter.report({ record: RECORD, send, decision: decision('rejected', { id: 's2' }) }), null);
	assert.equal(gaia.calls.length, 2);
	assert.equal(frames.length, 2);
	assert.deepEqual(logger.lines, [
		'collab: decision accepted on req-1/s1 not recorded (422, likely already recorded)',
		'collab: decision rejected on req-1/s2 not recorded (503)'
	]);
	assert.ok(logger.lines.every((line) => !line.includes('tok-b')));
});

test('a rejection reason from the deciding connection is sent and recorded once, with that person\'s token', async () => {
	const { gaia, logger, reporter, frames, send } = setup();
	await reporter.report({ record: RECORD, send, decision: decision('rejected') });
	const reason = { documentName: DOC, connection: editor, suggestionId: 's1', reason: 'Too long' };
	assert.equal(await reporter.addReason({ ...reason, connection: { context: { userId: 'user-b' } } }), false);
	assert.equal(await reporter.addReason(reason), true);
	assert.equal(await reporter.addReason(reason), false);
	assert.deepEqual(frames.at(-1), { type: 'suggestion', id: 's1', state: 'rejected', by: 'user-b', reason: 'Too long' });
	assert.deepEqual(gaia.calls.filter(({ call }) => call === 'reason'), [{ call: 'reason', token: 'tok-b', id: 'dec-1', reason: 'Too long' }]);

	gaia.fail(503);
	await reporter.report({ record: RECORD, send, decision: decision('rejected', { id: 's2' }) });
	assert.equal(await reporter.addReason({ ...reason, suggestionId: 's2' }), false);
	assert.ok(logger.lines.every((line) => !line.includes('Too long')));
});

test('no reason for an accept, a restore\'s rejection, or after the window', async () => {
	let now = 0;
	const { reporter, send } = setup({ now: () => now });
	const take = (suggestionId) => reporter.addReason({ documentName: DOC, connection: editor, suggestionId, reason: 'No' });
	await reporter.report({ record: RECORD, send, decision: decision('accepted') });
	await reporter.report({ record: RECORD, send, decision: decision('rejected', { id: 's2', token: null, connection: null }) });
	await reporter.report({ record: RECORD, send, decision: decision('rejected', { id: 's3' }) });
	now = 60001;
	assert.deepEqual(await Promise.all(['s1', 's2', 's3'].map(take)), [false, false, false]);
});

test('decision.reason: only a valid message reaches the reporter, trimmed', async () => {
	const seen = [];
	const handle = createDecisionReasonHandler({ decisions: { addReason: (args) => { seen.push(args); return Promise.resolve(true); } } });
	const message = (fields) => ({ documentName: DOC, connection: editor, message: { type: 'decision.reason', ...fields } });
	handle(message({ suggestionId: 's1', reason: '   ' }));
	handle(message({ suggestionId: 's1', reason: 'x'.repeat(MAX_REASON_LENGTH + 1) }));
	handle(message({ reason: 'Why' }));
	handle(message({ suggestionId: 's1', reason: 42 }));
	handle(message({ suggestionId: 's1', reason: '  Too long  ' }));
	await new Promise(setImmediate);
	assert.deepEqual(seen, [{ documentName: DOC, connection: editor, suggestionId: 's1', reason: 'Too long' }]);
});

test('decision.reason: a failing reporter is logged, never an unhandled rejection', async () => {
	const logger = fakeLogger();
	const handle = createDecisionReasonHandler({ decisions: { addReason: () => { throw new Error('socket closed'); } }, logger });
	handle({ documentName: DOC, connection: editor, message: { type: 'decision.reason', suggestionId: 's1', reason: 'Why' } });
	await new Promise(setImmediate);
	assert.deepEqual(logger.lines, ['collab: decision.reason on s1 failed (Error)']);
});

test('a person decision with no token is not recorded under a writer token', async () => {
	const writers = new WriterTokens();
	writers.add('socket-1', 'tok-w');
	const { gaia, logger, reporter, frames, send } = setup({ writers });
	assert.equal(await reporter.report({ record: RECORD, send, decision: decision('accepted', { token: null }) }), null);
	assert.equal(frames.length, 1);
	assert.deepEqual(gaia.calls, []);
	assert.deepEqual(logger.lines, ['collab: decision accepted on req-1/s1 not recorded (no token for the person)']);
});
