const test = require('node:test');
const assert = require('node:assert/strict');
const { createHermesApp } = require('../../src/app');
const { createJsonLogger } = require('../../src/telemetry/json-logger');

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const META_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';

const config = {
	port: 0,
	hermesSecret: 'test-secret',
	gaiaUrl: 'http://unused.test',
	corsOrigin: '*',
	authCacheTtlMs: 1000,
	authCacheMaxEntries: 10
};

function envelope(overrides = {}) {
	return {
		schemaVersion: 1,
		eventId: 'event-1',
		eventName: 'issue.created',
		occurredAt: '2026-12-13T10:00:00Z',
		projectId: 'project-1',
		resource: { type: 'issue', id: 'issue-1' },
		actorId: null,
		changes: { status: 'open' },
		...overrides
	};
}

async function startApp(t) {
	const lines = [];
	const logger = createJsonLogger({ write: (_level, line) => lines.push(JSON.parse(line)) });
	const hermes = createHermesApp({ config, logger, loadSession: async () => null });
	await new Promise((resolve) => hermes.httpServer.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		hermes.httpServer.closeAllConnections();
		hermes.io.close();
	});
	const baseUrl = `http://127.0.0.1:${hermes.httpServer.address().port}`;
	const publish = (body, headers = {}) => fetch(`${baseUrl}/publish`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-hermes-secret': 'test-secret', ...headers },
		body: JSON.stringify(body)
	});
	return { lines, publish };
}

test('a publish logs the trace id of its traceparent header as correlation_id', async (t) => {
	const { lines, publish } = await startApp(t);
	const response = await publish(envelope(), { traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` });
	assert.equal(response.status, 200);

	const published = lines.filter((line) => line.eventId === 'event-1');
	assert.equal(published.length, 1);
	assert.equal(published[0].correlation_id, TRACE_ID);
	assert.equal(published[0].service, 'hermes');
	assert.equal(JSON.stringify(published[0]).includes('"open"'), false, 'no payload contents');
});

test('without the header the trace id of meta.traceparent is used', async (t) => {
	const { lines, publish } = await startApp(t);
	await publish(envelope({ meta: { traceparent: `00-${META_TRACE_ID}-00f067aa0ba902b7-01` } }));
	assert.equal(lines.find((line) => line.eventId === 'event-1').correlation_id, META_TRACE_ID);
});

test('a rejected publish logs its correlation id too', async (t) => {
	const { lines, publish } = await startApp(t);
	const response = await publish({ eventId: 'bad' }, { traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` });
	assert.equal(response.status, 400);
	assert.equal(lines.find((line) => line.msg === 'publish rejected invalid_event').correlation_id, TRACE_ID);
});

test('an invalid or missing traceparent leaves correlation_id null', async (t) => {
	const { lines, publish } = await startApp(t);
	await publish(envelope({ eventId: 'event-2' }), { traceparent: 'garbage' });
	await publish(envelope({ eventId: 'event-3' }));
	assert.equal(lines.find((line) => line.eventId === 'event-2').correlation_id, null);
	assert.equal(lines.find((line) => line.eventId === 'event-3').correlation_id, null);
});
