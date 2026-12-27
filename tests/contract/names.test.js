const test = require('node:test');
const assert = require('node:assert/strict');
const {
	EVENT_ALLOWLIST,
	USER_SCOPED_EVENTS,
	DUAL_SCOPED_EVENTS,
	RUNTIMES_SCOPE,
	RUNTIME_SCOPED_EVENTS,
	SERVICE_SCOPED_EVENTS,
	serviceKindFromScope,
	isServiceScopedEvent,
	isAllowedOnServiceScope,
	userIdFromScope
} = require('../../src/contract');

test('event allowlist is the exact approved contract', () => {
	assert.deepEqual(EVENT_ALLOWLIST, [
		'issue.status.changed',
		'issue.assignee.changed',
		'milestone.created',
		'milestone.completed',
		'issue.created',
		'issue.dates.changed',
		'issue.dependency.created',
		'issue.dependency.deleted',
		'conversation.comment.created',
		'conversation.comment.updated',
		'conversation.comment.deleted',
		'conversation.vote.added',
		'conversation.vote.removed',
		'conversation.created',
		'notification.created',
		'idea.created',
		'idea.updated',
		'idea.message.created',
		'idea.plan.created',
		'idea.plan.status.changed',
		'idea.planissue.created',
		'doc.created',
		'doc.updated',
		'doc.deleted',
		'workflow.agent.run.requested',
		'agent.retry.requested',
		'user.access.changed',
		'user.mentioned',
		'workflow.run.started',
		'workflow.run.finished',
		'search.semantic.changed',
		'chatroom.created',
		'chatroom.updated',
		'chatroom.comment.created',
		'chatroom.comment.updated',
		'chatroom.comment.deleted'
	]);
});

test('user-scoped events are the exact approved set', () => {
	assert.deepEqual([...USER_SCOPED_EVENTS], [
		'notification.created',
		'workflow.agent.run.requested',
		'agent.retry.requested',
		'user.access.changed',
		'user.mentioned',
		'chatroom.created',
		'chatroom.updated',
		'chatroom.comment.created',
		'chatroom.comment.updated',
		'chatroom.comment.deleted'
	]);
});

test('the runtimes scope carries the agent run and retry requests only', () => {
	assert.equal(RUNTIMES_SCOPE, 'runtimes');
	assert.deepEqual([...RUNTIME_SCOPED_EVENTS], ['workflow.agent.run.requested', 'agent.retry.requested']);
});

test('userIdFromScope returns the user id of a user scope only', () => {
	assert.equal(userIdFromScope('user:42'), '42');
	assert.equal(userIdFromScope('user:'), null);
	assert.equal(userIdFromScope('project-1'), null);
	assert.equal(userIdFromScope(undefined), null);
});

test('the ares service scope carries search.semantic.changed only', () => {
	assert.deepEqual([...SERVICE_SCOPED_EVENTS.keys()], ['ares']);
	assert.deepEqual([...SERVICE_SCOPED_EVENTS.get('ares')], ['search.semantic.changed']);
	assert.equal(isServiceScopedEvent('search.semantic.changed'), true);
	assert.equal(isServiceScopedEvent('issue.created'), false);
	assert.equal(isAllowedOnServiceScope('service:ares', 'search.semantic.changed'), true);
	assert.equal(isAllowedOnServiceScope('service:ares', 'issue.created'), false);
	assert.equal(isAllowedOnServiceScope('service:runtime', 'search.semantic.changed'), false);
	assert.equal(isAllowedOnServiceScope('project-1', 'search.semantic.changed'), false);
});

test('serviceKindFromScope returns the service kind of a service scope only', () => {
	assert.equal(serviceKindFromScope('service:ares'), 'ares');
	assert.equal(serviceKindFromScope('service:'), null);
	assert.equal(serviceKindFromScope('user:42'), null);
	assert.equal(serviceKindFromScope(undefined), null);
});

test('workflow.run.started is project-scoped: not user, runtime or service scoped', () => {
	assert.equal(EVENT_ALLOWLIST.includes('workflow.run.started'), true);
	assert.equal(USER_SCOPED_EVENTS.has('workflow.run.started'), false);
	assert.equal(RUNTIME_SCOPED_EVENTS.has('workflow.run.started'), false);
	assert.equal(isServiceScopedEvent('workflow.run.started'), false);
});

test('workflow.run.finished is project-scoped: not user, runtime or service scoped', () => {
	assert.equal(EVENT_ALLOWLIST.includes('workflow.run.finished'), true);
	assert.equal(USER_SCOPED_EVENTS.has('workflow.run.finished'), false);
	assert.equal(RUNTIME_SCOPED_EVENTS.has('workflow.run.finished'), false);
	assert.equal(isServiceScopedEvent('workflow.run.finished'), false);
});

test('dual-scoped events are the conversation events, none of them user-only (D-038)', () => {
	assert.deepEqual([...DUAL_SCOPED_EVENTS], [
		'conversation.created',
		'conversation.comment.created',
		'conversation.comment.updated',
		'conversation.comment.deleted',
		'conversation.vote.added',
		'conversation.vote.removed'
	]);
	for (const name of DUAL_SCOPED_EVENTS) {
		assert.equal(EVENT_ALLOWLIST.includes(name), true, name);
		assert.equal(USER_SCOPED_EVENTS.has(name), false, name);
	}
});

test('chatroom events are user-scoped only: not dual, runtime or service scoped (D-040)', () => {
	for (const name of ['chatroom.created', 'chatroom.updated', 'chatroom.comment.created', 'chatroom.comment.updated', 'chatroom.comment.deleted']) {
		assert.equal(EVENT_ALLOWLIST.includes(name), true, name);
		assert.equal(USER_SCOPED_EVENTS.has(name), true, name);
		assert.equal(DUAL_SCOPED_EVENTS.has(name), false, name);
		assert.equal(RUNTIME_SCOPED_EVENTS.has(name), false, name);
		assert.equal(isServiceScopedEvent(name), false, name);
	}
});
