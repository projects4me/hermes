const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_INTENTS } = require('../../src/contract');
const { compositeRoom } = require('../../src/intents/rooms');
const { evaluateIntentSet } = require('../../src/intents/evaluate');

test('intent evaluation authorizes, deduplicates, and rejects stale revisions', () => {
	const state = { revision: 1, rooms: new Set() };
	const payload = {
		protocolVersion: 1,
		revision: 2,
		intents: [
			{ projectId: 'p/1', eventName: 'issue.created' },
			{ projectId: 'p/1', eventName: 'issue.created' },
			{ projectId: 'p2', eventName: 'milestone.created' }
		]
	};
	const result = evaluateIntentSet(payload, state, ['p/1']);

	assert.equal(result.ok, true);
	assert.deepEqual(result.ack.accepted, [
		{ projectId: 'p/1', eventName: 'issue.created' }
	]);
	assert.deepEqual(result.ack.rejected, [
		{ projectId: 'p/1', eventName: 'issue.created', reason: 'duplicate_intent' },
		{ projectId: 'p2', eventName: 'milestone.created', reason: 'project_not_authorized' }
	]);
	assert.deepEqual([...result.nextState.rooms], [
		compositeRoom('p/1', 'issue.created')
	]);

	const stale = evaluateIntentSet({ ...payload, revision: 1 }, state, ['p/1']);
	assert.equal(stale.ok, false);
	assert.equal(stale.stale, true);
	assert.equal(stale.ack.rejected[0].reason, 'stale_revision');
});

test('intent payload is capped at the contract maximum', () => {
	const intent = { projectId: 'p1', eventName: 'issue.created' };
	const result = evaluateIntentSet({
		protocolVersion: 1,
		revision: 0,
		intents: Array.from({ length: MAX_INTENTS + 1 }, () => intent)
	}, { revision: -1, rooms: new Set() }, ['p1']);

	assert.equal(result.ok, false);
	assert.equal(result.ack.rejected[0].reason, 'invalid_payload');
});

test('notification.created intent accepted for own user scope', () => {
	const state = { revision: -1, rooms: new Set() };
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: [{ projectId: 'user:user-1', eventName: 'notification.created' }]
		},
		state,
		[],
		'user-1'
	);
	assert.equal(result.ok, true);
	assert.equal(result.ack.accepted.length, 1);
	assert.equal(result.ack.rejected.length, 0);
	assert.deepEqual([...result.nextState.rooms], [
		compositeRoom('user:user-1', 'notification.created')
	]);
});

test('notification.created intent rejected for a different user scope', () => {
	const state = { revision: -1, rooms: new Set() };
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: [{ projectId: 'user:user-2', eventName: 'notification.created' }]
		},
		state,
		[],
		'user-1'
	);
	assert.equal(result.ok, true);
	assert.equal(result.ack.accepted.length, 0);
	assert.equal(result.ack.rejected[0].reason, 'project_not_authorized');
});

const IDEA_EVENTS = [
	'idea.created',
	'idea.updated',
	'idea.message.created',
	'idea.plan.created',
	'idea.plan.status.changed',
	'idea.planissue.created'
];

test('idea event intents are accepted for a project member', () => {
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: IDEA_EVENTS.map((eventName) => ({ projectId: 'project-1', eventName }))
		},
		{ revision: -1, rooms: new Set() },
		['project-1'],
		'user-1'
	);
	assert.equal(result.ok, true);
	assert.equal(result.ack.rejected.length, 0);
	assert.deepEqual([...result.nextState.rooms],
		IDEA_EVENTS.map((eventName) => compositeRoom('project-1', eventName)));
});

test('idea event intents are rejected for a non-member', () => {
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: IDEA_EVENTS.map((eventName) => ({ projectId: 'project-2', eventName }))
		},
		{ revision: -1, rooms: new Set() },
		['project-1'],
		'user-1'
	);
	assert.equal(result.ok, true);
	assert.equal(result.ack.accepted.length, 0);
	assert.deepEqual(result.ack.rejected.map((r) => r.reason),
		IDEA_EVENTS.map(() => 'project_not_authorized'));
});

const AGENT_RUN_EVENT = 'workflow.agent.run.requested';

test('workflow.agent.run.requested intent accepted for the agent user scope', () => {
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: [{ projectId: 'user:agent-1', eventName: AGENT_RUN_EVENT }]
		},
		{ revision: -1, rooms: new Set() },
		['project-1'],
		'agent-1'
	);
	assert.equal(result.ok, true);
	assert.equal(result.ack.rejected.length, 0);
	assert.deepEqual([...result.nextState.rooms], [
		compositeRoom('user:agent-1', AGENT_RUN_EVENT)
	]);
});

test('workflow.agent.run.requested intent rejected for another user or a project scope', () => {
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: [
				{ projectId: 'user:agent-2', eventName: AGENT_RUN_EVENT },
				{ projectId: 'project-1', eventName: AGENT_RUN_EVENT }
			]
		},
		{ revision: -1, rooms: new Set() },
		['project-1'],
		'agent-1'
	);
	assert.equal(result.ok, true);
	assert.equal(result.ack.accepted.length, 0);
	assert.deepEqual(result.ack.rejected.map((r) => r.reason),
		['project_not_authorized', 'project_not_authorized']);
});

test('a runtime socket may subscribe to workflow.agent.run.requested on the runtimes scope', () => {
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: [{ projectId: 'runtimes', eventName: AGENT_RUN_EVENT }]
		},
		{ revision: -1, rooms: new Set() },
		[],
		null,
		'runtime'
	);
	assert.equal(result.ok, true);
	assert.equal(result.ack.rejected.length, 0);
	assert.deepEqual([...result.nextState.rooms], [compositeRoom('runtimes', AGENT_RUN_EVENT)]);
});

const AGENT_RETRY_EVENT = 'agent.retry.requested';

test('agent.retry.requested takes the same scopes as the agent run request', () => {
	const accepted = evaluateIntentSet(
		{ protocolVersion: 1, revision: 0, intents: [{ projectId: 'user:agent-1', eventName: AGENT_RETRY_EVENT }] },
		{ revision: -1, rooms: new Set() },
		['project-1'],
		'agent-1'
	);
	assert.equal(accepted.ack.rejected.length, 0);
	assert.deepEqual([...accepted.nextState.rooms], [compositeRoom('user:agent-1', AGENT_RETRY_EVENT)]);

	const rejected = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: [
				{ projectId: 'user:agent-2', eventName: AGENT_RETRY_EVENT },
				{ projectId: 'project-1', eventName: AGENT_RETRY_EVENT }
			]
		},
		{ revision: -1, rooms: new Set() },
		['project-1'],
		'agent-1'
	);
	assert.equal(rejected.ack.accepted.length, 0);
	assert.deepEqual(rejected.ack.rejected.map((r) => r.reason),
		['project_not_authorized', 'project_not_authorized']);

	const runtime = evaluateIntentSet(
		{ protocolVersion: 1, revision: 0, intents: [{ projectId: 'runtimes', eventName: AGENT_RETRY_EVENT }] },
		{ revision: -1, rooms: new Set() },
		[],
		null,
		'runtime'
	);
	assert.equal(runtime.ack.rejected.length, 0);
	assert.deepEqual([...runtime.nextState.rooms], [compositeRoom('runtimes', AGENT_RETRY_EVENT)]);
});

test('a runtime socket is refused every other intent', () => {
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: [
				{ projectId: 'runtimes', eventName: 'notification.created' },
				{ projectId: 'runtimes', eventName: 'issue.created' },
				{ projectId: 'project-1', eventName: 'issue.created' },
				{ projectId: 'user:null', eventName: AGENT_RUN_EVENT },
				{ projectId: 'user:null', eventName: 'notification.created' }
			]
		},
		{ revision: -1, rooms: new Set() },
		['project-1'],
		null,
		'runtime'
	);
	assert.equal(result.ok, true);
	assert.equal(result.ack.accepted.length, 0);
	assert.equal(result.ack.rejected.length, 5);
	assert.ok(result.ack.rejected.every((r) => r.reason === 'project_not_authorized'));
});

test('user and agent sockets are refused the runtimes scope', () => {
	for (const projectIds of [[], ['runtimes']]) {
		const result = evaluateIntentSet(
			{
				protocolVersion: 1,
				revision: 0,
				intents: [
					{ projectId: 'runtimes', eventName: AGENT_RUN_EVENT },
					{ projectId: 'runtimes', eventName: 'issue.created' }
				]
			},
			{ revision: -1, rooms: new Set() },
			projectIds,
			'agent-1'
		);
		assert.equal(result.ok, true);
		assert.equal(result.ack.accepted.length, 0);
		assert.deepEqual(result.ack.rejected.map((r) => r.reason),
			['project_not_authorized', 'project_not_authorized']);
	}
});

const SEARCH_EVENT = 'search.semantic.changed';

test('a service socket may subscribe to its kind\'s events on its own service scope only', () => {
	const result = evaluateIntentSet(
		{
			protocolVersion: 1,
			revision: 0,
			intents: [
				{ projectId: 'service:ares', eventName: SEARCH_EVENT },
				{ projectId: 'service:ares', eventName: 'issue.created' },
				{ projectId: 'service:runtime', eventName: SEARCH_EVENT },
				{ projectId: 'project-1', eventName: SEARCH_EVENT },
				{ projectId: 'project-1', eventName: 'issue.created' },
				{ projectId: 'runtimes', eventName: AGENT_RUN_EVENT },
				{ projectId: 'user:null', eventName: 'notification.created' }
			]
		},
		{ revision: -1, rooms: new Set() },
		['project-1'],
		null,
		'ares'
	);
	assert.equal(result.ok, true);
	assert.deepEqual(result.ack.accepted, [{ projectId: 'service:ares', eventName: SEARCH_EVENT }]);
	assert.deepEqual([...result.nextState.rooms], [compositeRoom('service:ares', SEARCH_EVENT)]);
	assert.equal(result.ack.rejected.length, 6);
	assert.ok(result.ack.rejected.every((r) => r.reason === 'project_not_authorized'));
});

test('user, agent and runtime sockets are refused service scopes and service-scoped events', () => {
	for (const serviceKind of [null, 'runtime']) {
		const result = evaluateIntentSet(
			{
				protocolVersion: 1,
				revision: 0,
				intents: [
					{ projectId: 'service:ares', eventName: SEARCH_EVENT },
					{ projectId: 'service:ares', eventName: 'issue.created' },
					{ projectId: 'project-1', eventName: SEARCH_EVENT },
					{ projectId: 'user:agent-1', eventName: SEARCH_EVENT }
				]
			},
			{ revision: -1, rooms: new Set() },
			['project-1', 'service:ares'],
			'agent-1',
			serviceKind
		);
		assert.equal(result.ok, true);
		assert.deepEqual(result.ack.accepted, []);
		assert.ok(result.ack.rejected.every((r) => r.reason === 'project_not_authorized'));
	}
});

const CONVERSATION_EVENTS = [
	'conversation.created',
	'conversation.comment.created',
	'conversation.comment.updated',
	'conversation.comment.deleted',
	'conversation.vote.added',
	'conversation.vote.removed'
];

function evaluateOne(intent, projectIds, userId) {
	return evaluateIntentSet(
		{ protocolVersion: 1, revision: 0, intents: [intent] },
		{ revision: -1, rooms: new Set() },
		projectIds,
		userId
	);
}

test('conversation event intents are accepted on the own user scope (D-038)', () => {
	for (const eventName of CONVERSATION_EVENTS) {
		const result = evaluateOne({ projectId: 'user:user-1', eventName }, [], 'user-1');
		assert.equal(result.ack.accepted.length, 1, eventName);
		assert.deepEqual([...result.nextState.rooms], [compositeRoom('user:user-1', eventName)]);
	}
});

test('conversation event intents are refused on another user\'s scope', () => {
	for (const eventName of CONVERSATION_EVENTS) {
		const result = evaluateOne({ projectId: 'user:user-2', eventName }, ['p1'], 'user-1');
		assert.equal(result.ack.accepted.length, 0, eventName);
		assert.equal(result.ack.rejected[0].reason, 'project_not_authorized');
	}
});

test('conversation event intents on a project scope still need membership', () => {
	for (const eventName of CONVERSATION_EVENTS) {
		assert.equal(evaluateOne({ projectId: 'p1', eventName }, ['p1'], 'user-1').ack.accepted.length, 1, eventName);
		const refused = evaluateOne({ projectId: 'p2', eventName }, ['p1'], 'user-1');
		assert.equal(refused.ack.rejected[0].reason, 'project_not_authorized', eventName);
	}
});

test('a user scope is refused when the socket has no user id', () => {
	const result = evaluateOne({ projectId: 'user:undefined', eventName: 'conversation.created' }, [], undefined);
	assert.equal(result.ack.accepted.length, 0);
});

test('other project events are still refused on the own user scope', () => {
	const result = evaluateOne({ projectId: 'user:user-1', eventName: 'issue.created' }, [], 'user-1');
	assert.equal(result.ack.rejected[0].reason, 'project_not_authorized');
});

test('a user-scoped event is refused when the socket has no user id', () => {
	for (const userId of [undefined, null, '']) {
		const result = evaluateOne({ projectId: `user:${userId}`, eventName: 'notification.created' }, [], userId);
		assert.equal(result.ack.accepted.length, 0, String(userId));
	}
});

const CHATROOM_EVENTS = [
	'chatroom.created',
	'chatroom.updated',
	'chatroom.comment.created',
	'chatroom.comment.updated',
	'chatroom.comment.deleted'
];

test('chatroom event intents are accepted on the own user scope (D-040)', () => {
	for (const eventName of CHATROOM_EVENTS) {
		const result = evaluateOne({ projectId: 'user:user-1', eventName }, ['p1'], 'user-1');
		assert.equal(result.ack.accepted.length, 1, eventName);
		assert.deepEqual([...result.nextState.rooms], [compositeRoom('user:user-1', eventName)]);
	}
});

test('chatroom event intents are refused on a project scope, even for a member (D-040)', () => {
	for (const eventName of CHATROOM_EVENTS) {
		const result = evaluateOne({ projectId: 'p1', eventName }, ['p1'], 'user-1');
		assert.equal(result.ack.accepted.length, 0, eventName);
		assert.equal(result.ack.rejected[0].reason, 'project_not_authorized', eventName);
	}
});

test('chatroom event intents are refused on another user\'s scope or without a user id (D-040)', () => {
	for (const eventName of CHATROOM_EVENTS) {
		const other = evaluateOne({ projectId: 'user:user-2', eventName }, ['p1'], 'user-1');
		assert.equal(other.ack.rejected[0].reason, 'project_not_authorized', eventName);
		const anonymous = evaluateOne({ projectId: 'user:undefined', eventName }, [], undefined);
		assert.equal(anonymous.ack.accepted.length, 0, eventName);
	}
});
