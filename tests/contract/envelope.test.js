const test = require('node:test');
const assert = require('node:assert/strict');
const { validateEventEnvelope } = require('../../src/contract');

test('event envelope validation accepts version 1 and rejects unknown events', () => {
	const envelope = {
		schemaVersion: 1,
		eventId: 'event-1',
		eventName: 'issue.created',
		occurredAt: '2026-08-20T10:00:00Z',
		projectId: 'project-1',
		resource: { type: 'issue', id: 'issue-1' },
		actorId: null,
		changes: {},
		meta: { source: 'test' }
	};
	assert.equal(validateEventEnvelope(envelope), true);
	assert.equal(validateEventEnvelope({ ...envelope, eventName: 'issue.deleted' }), false);
	assert.equal(validateEventEnvelope({ ...envelope, originSocketId: 'abc123' }), false);
});

test('event envelope validation accepts every idea event with meta.ideaId', () => {
	const ideaEvents = [
		'idea.created',
		'idea.updated',
		'idea.message.created',
		'idea.plan.created',
		'idea.plan.status.changed',
		'idea.planissue.created'
	];
	for (const eventName of ideaEvents) {
		const envelope = {
			schemaVersion: 1,
			eventId: `event-${eventName}`,
			eventName,
			occurredAt: '2026-10-22T10:00:00Z',
			projectId: 'project-1',
			resource: { type: 'idea', id: 'idea-1' },
			actorId: 'user-1',
			changes: {},
			meta: { ideaId: 'idea-1' }
		};
		assert.equal(validateEventEnvelope(envelope), true, eventName);
	}
});

test('event envelope validation accepts every doc event and rejects unknown doc events', () => {
	const base = {
		schemaVersion: 1,
		occurredAt: '2026-11-13T10:00:00Z',
		projectId: 'project-1',
		resource: { type: 'doc', id: 'doc-1' },
		actorId: 'user-1',
		changes: { title: true, locked: true }
	};
	for (const eventName of ['doc.created', 'doc.updated', 'doc.deleted']) {
		assert.equal(validateEventEnvelope({ ...base, eventId: `event-${eventName}`, eventName }), true, eventName);
	}
	assert.equal(validateEventEnvelope({ ...base, eventId: 'event-x', eventName: 'doc.content.changed' }), false);
	assert.equal(validateEventEnvelope({ ...base, eventId: 'event-y', eventName: 'doc.restored' }), false);
});

test('event envelope validation accepts workflow.agent.run.requested with run ids in meta', () => {
	const envelope = {
		schemaVersion: 1,
		eventId: 'event-run-1',
		eventName: 'workflow.agent.run.requested',
		occurredAt: '2026-10-22T10:00:00Z',
		projectId: 'user:agent-1',
		resource: { type: 'workflowRun', id: 'run-1' },
		actorId: null,
		changes: {},
		meta: {
			workflowId: 'workflow-1',
			stepId: 'step-1',
			entityType: 'issue',
			entityId: 'issue-1'
		}
	};
	assert.equal(validateEventEnvelope(envelope), true);
	assert.equal(validateEventEnvelope({ ...envelope, prompt: 'do it' }), false);
});

test('the runtimes scope is accepted on /publish for workflow.agent.run.requested only', () => {
	const envelope = {
		schemaVersion: 1,
		eventId: 'event-run-2',
		eventName: 'workflow.agent.run.requested',
		occurredAt: '2026-11-09T10:00:00Z',
		projectId: 'runtimes',
		resource: { type: 'workflowRun', id: 'run-1' },
		actorId: null,
		changes: {},
		meta: { workflowId: 'workflow-1', stepId: 'step-1', entityType: 'issue', entityId: 'issue-1' }
	};
	assert.equal(validateEventEnvelope(envelope), true);
	assert.equal(validateEventEnvelope({ ...envelope, eventName: 'notification.created' }), false);
	assert.deepEqual(validateEventEnvelope.errors.map((e) => e.path), ['/projectId']);
	assert.equal(validateEventEnvelope({ ...envelope, eventName: 'issue.created' }), false);
});

test('the runtimes scope is accepted on /publish for agent.retry.requested', () => {
	const envelope = {
		schemaVersion: 1,
		eventId: 'event-retry-1',
		eventName: 'agent.retry.requested',
		occurredAt: '2026-12-27T10:00:00Z',
		projectId: 'runtimes',
		resource: { type: 'agentBlock', id: 'block-1' },
		actorId: null,
		changes: {},
		meta: { blockId: 'block-1', issueId: 'issue-1', agentId: 'agent-1', attempt: 2 }
	};
	assert.equal(validateEventEnvelope(envelope), true);
	assert.equal(validateEventEnvelope({ ...envelope, projectId: 'user:agent-1' }), true);
	assert.equal(validateEventEnvelope({ ...envelope, eventName: 'issue.created' }), false);
});

test('search.semantic.changed is accepted on /publish on the ares service scope only', () => {
	const envelope = {
		schemaVersion: 1,
		eventId: 'event-search-1',
		eventName: 'search.semantic.changed',
		occurredAt: '2026-11-17T10:00:00Z',
		projectId: 'service:ares',
		resource: { type: 'issue', id: 'issue-1' },
		actorId: null,
		changes: {},
		meta: { projectId: 'project-1' }
	};
	assert.equal(validateEventEnvelope(envelope), true);
	for (const projectId of ['project-1', 'user:user-1', 'runtimes', 'service:runtime', 'service:', 'service:ares ', 'Service:ares']) {
		assert.equal(validateEventEnvelope({ ...envelope, projectId }), false, projectId);
		assert.deepEqual(validateEventEnvelope.errors.map((e) => e.path), ['/projectId'], projectId);
	}
	for (const projectId of ['service:ares', 'service:', 'service:unknown']) {
		assert.equal(validateEventEnvelope({ ...envelope, projectId, eventName: 'issue.created' }), false, projectId);
		assert.deepEqual(validateEventEnvelope.errors.map((e) => e.path), ['/projectId'], projectId);
	}
});

test('conversation events are accepted on /publish on a project or a user scope (D-038)', () => {
	const envelope = {
		schemaVersion: 1,
		eventId: 'event-1',
		eventName: 'conversation.comment.created',
		occurredAt: '2026-12-08T10:00:00Z',
		projectId: 'project-1',
		resource: { type: 'conversationroom', id: 'room-1' },
		actorId: 'user-1',
		changes: {}
	};
	assert.equal(validateEventEnvelope(envelope), true);
	assert.equal(validateEventEnvelope({ ...envelope, projectId: 'user:user-2' }), true);
	assert.equal(validateEventEnvelope({ ...envelope, projectId: 'runtimes' }), false);
	assert.equal(validateEventEnvelope({ ...envelope, projectId: 'service:ares' }), false);
});
