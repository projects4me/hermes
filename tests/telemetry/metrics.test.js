const test = require('node:test');
const assert = require('node:assert/strict');
const { startMetricsExporter } = require('../../src/telemetry/metrics-exporter');
const { registerRelayInstruments, COUNTERS } = require('../../src/telemetry/relay-instruments');
const { createCounters } = require('../../src/metrics');

/**
 * The OTel packages come from `npm install` (CI does it). A test container
 * whose node_modules predates them skips the export test instead of failing
 * on the require.
 */
function loadSdkMetrics() {
	try {
		return require('@opentelemetry/sdk-metrics');
	} catch (error) {
		if (error.code === 'MODULE_NOT_FOUND') {
			return null;
		}
		throw error;
	}
}

const sdkMetrics = loadSdkMetrics();
const SKIP_EXPORT = sdkMetrics ? false : '@opentelemetry/sdk-metrics is not installed here (run npm install)';

const TELEMETRY = {
	otlpEndpoint: 'http://collector.test:4318',
	serviceName: 'hermes',
	environment: 'test',
	exportIntervalMs: 60000
};

function fakeIo({ clients = 0, rooms = new Map() } = {}) {
	return { engine: { clientsCount: clients }, sockets: { adapter: { rooms } } };
}

function byName(collected) {
	const metrics = {};
	for (const scope of collected.resourceMetrics.scopeMetrics) {
		for (const metric of scope.metrics) {
			metrics[metric.descriptor.name] = metric.dataPoints;
		}
	}
	return metrics;
}

function pointFor(points, result) {
	return points.find((point) => point.attributes.result === result).value;
}

test('telemetry is off without an OTLP endpoint and registers nothing', () => {
	let registered = false;
	const register = () => { registered = true; };
	assert.equal(startMetricsExporter({ ...TELEMETRY, otlpEndpoint: null }, register), null);
	assert.equal(startMetricsExporter(undefined, register), null);
	assert.equal(registered, false);
});

test('with an endpoint the counters and gauges are exported with the hermes resource', { skip: SKIP_EXPORT }, async (t) => {
	class TestReader extends sdkMetrics.MetricReader {
		async onForceFlush() {}
		async onShutdown() {}
	}

	const counters = createCounters();
	counters.auth.accepted = 3;
	counters.auth.rejected = 1;
	counters.auth.cacheHits = 5;
	counters.publish.accepted = 7;
	counters.publish.rejected = 2;
	counters.publish.zeroSubscribers = 4;
	counters.intents.staleRevisions = 1;
	const rooms = new Map([
		['v1:intent:p1:issue.created', new Set(['s1'])],
		['v1:intent:p1:issue.updated', new Set()],
		['s1', new Set(['s1'])]
	]);
	const reader = new TestReader();
	const metrics = startMetricsExporter(
		TELEMETRY,
		(meter) => registerRelayInstruments(meter, { counters, io: fakeIo({ clients: 2, rooms }) }),
		{ reader }
	);
	t.after(() => metrics.shutdown());
	assert.ok(metrics);

	const collected = await reader.collect();
	assert.equal(collected.resourceMetrics.resource.attributes['service.name'], 'hermes');
	assert.equal(collected.resourceMetrics.resource.attributes['deployment.environment'], 'test');

	const exported = byName(collected);
	assert.equal(pointFor(exported.p4m_hermes_auth_total, 'accepted'), 3);
	assert.equal(pointFor(exported.p4m_hermes_auth_total, 'rejected'), 1);
	assert.equal(pointFor(exported.p4m_hermes_auth_total, 'expired'), 0);
	assert.equal(pointFor(exported.p4m_hermes_auth_cache_total, 'hit'), 5);
	assert.equal(pointFor(exported.p4m_hermes_publish_total, 'accepted'), 7);
	assert.equal(pointFor(exported.p4m_hermes_publish_total, 'rejected'), 2);
	assert.equal(pointFor(exported.p4m_hermes_intent_sets_total, 'stale_revision'), 1);
	assert.equal(exported.p4m_hermes_publish_zero_subscribers_total[0].value, 4);
	assert.equal(exported.p4m_hermes_sockets_connected[0].value, 2);
	assert.equal(exported.p4m_hermes_rooms[0].value, 1);

	counters.publish.accepted = 8;
	const again = byName(await reader.collect());
	assert.equal(pointFor(again.p4m_hermes_publish_total, 'accepted'), 8);
});

test('every in-memory counter is exported by exactly one instrument', () => {
	const covered = [];
	for (const spec of COUNTERS) {
		const fields = spec.results ? Object.values(spec.results) : [spec.value];
		for (const field of fields) {
			covered.push(`${spec.bucket}.${field}`);
		}
	}
	const counters = createCounters();
	const all = Object.entries(counters).flatMap(([bucket, values]) => Object.keys(values).map((field) => `${bucket}.${field}`));
	assert.deepEqual([...covered].sort(), [...all].sort());
});
