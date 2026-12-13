const test = require('node:test');
const assert = require('node:assert/strict');
const { createJsonLogger } = require('../../src/telemetry/json-logger');
const { startMetricsExporter } = require('../../src/telemetry/metrics-exporter');
const { registerCollabInstruments } = require('../../src/telemetry/collab-instruments');
const { createCollabCounters } = require('../../src/telemetry/collab-counters');
const { SavePolicy } = require('../../src/save-policy');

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
const TELEMETRY = { otlpEndpoint: 'http://collector.test:4318', serviceName: 'collab', environment: 'test', exportIntervalMs: 60000 };

test('the logger writes one JSON line with service collab and redacts tokens and payloads', () => {
	const lines = [];
	const logger = createJsonLogger({ write: (level, line) => lines.push(JSON.parse(line)) });
	logger.info('collab: doc saved', { token: 'abc', payload: { text: 'secret content' }, docId: 7 });
	logger.error(new Error('boom'));
	assert.equal(lines[0].service, 'collab');
	assert.equal(lines[0].level, 'info');
	assert.equal(lines[0].token, '[redacted]');
	assert.equal(lines[0].payload, '[redacted]');
	assert.equal(lines[0].docId, 7);
	assert.equal(lines[1].msg, 'boom');
});

test('metrics are off without an OTLP endpoint', () => {
	let registered = false;
	const result = startMetricsExporter({ ...TELEMETRY, otlpEndpoint: null }, () => { registered = true; });
	assert.equal(result, null);
	assert.equal(registered, false);
});

test('SavePolicy counts successful and failed saves', async () => {
	const counters = createCollabCounters();
	const outcomes = [true, false, 'throw'];
	const store = {
		has: () => false,
		save: async () => {
			const outcome = outcomes.shift();
			if (outcome === 'throw') {
				throw new Error('gaia down');
			}
			return outcome;
		}
	};
	const logger = { info() {}, warn() {}, error() {} };
	const policy = new SavePolicy({ store, finalSaveRetryMs: [], retry: {}, health: {}, logger, counters });
	await policy.trySave('doc', {}, false);
	await policy.trySave('doc', {}, false);
	await policy.trySave('doc', {}, false);
	assert.equal(counters.persistenceWrites, 1);
	assert.equal(counters.persistenceFailures, 2);
});

test('the p4m_collab_* instruments report the counters and gauges', { skip: SKIP_EXPORT }, async () => {
	const { InMemoryMetricExporter, PeriodicExportingMetricReader, AggregationTemporality } = sdkMetrics;
	const reader = new PeriodicExportingMetricReader({
		exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
		exportIntervalMillis: 3600000
	});
	const counters = { syncMessages: 5, syncErrors: 1, persistenceWrites: 3, persistenceFailures: 2 };
	const metrics = startMetricsExporter(TELEMETRY, (meter) => registerCollabInstruments(meter, {
		counters, connectedClients: () => 4, openDocuments: () => 2
	}), { reader });
	const collected = await reader.collect();
	const values = {};
	for (const scope of collected.resourceMetrics.scopeMetrics) {
		for (const metric of scope.metrics) {
			values[metric.descriptor.name] = metric.dataPoints[0].value;
		}
	}
	assert.deepEqual(values, {
		p4m_collab_clients_connected: 4,
		p4m_collab_documents_open: 2,
		p4m_collab_sync_messages_total: 5,
		p4m_collab_sync_errors_total: 1,
		p4m_collab_persistence_writes_total: 3,
		p4m_collab_persistence_failures_total: 2
	});
	await metrics.shutdown();
});
