const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, corsOriginOption } = require('../src/config');

test('development config keeps local defaults', () => {
	const config = loadConfig({});
	assert.equal(config.nodeEnv, 'development');
	assert.equal(config.hermesSecret, 'hermes-dev-secret');
	assert.equal(config.corsOrigin, 'http://localhost:4200');
});

test('production config requires secret and origin', () => {
	assert.throws(
		() => loadConfig({ NODE_ENV: 'production' }),
		/HERMES_SECRET is required when NODE_ENV is "production"/
	);
	assert.throws(
		() => loadConfig({ NODE_ENV: 'production', HERMES_SECRET: 'prod-secret' }),
		/CORS_ORIGIN is required in production/
	);

	const config = loadConfig({
		NODE_ENV: 'production',
		HERMES_SECRET: 'prod-secret',
		CORS_ORIGIN: 'https://app.example'
	});
	assert.equal(config.hermesSecret, 'prod-secret');
	assert.equal(config.corsOrigin, 'https://app.example');
});

test('development CORS reflects the request origin', () => {
	assert.equal(corsOriginOption('http://localhost:4200', 'development'), true);
});

test('production CORS allows listed and loopback origins', async () => {
	const origin = corsOriginOption(
		'https://app.example,https://admin.example',
		'production'
	);
	assert.equal(typeof origin, 'function');

	const allowed = await new Promise((resolve, reject) => {
		origin('https://app.example', (error, value) => {
			if (error) {
				return reject(error);
			}
			resolve(value);
		});
	});
	assert.equal(allowed, true);

	const loopback = await new Promise((resolve, reject) => {
		origin('http://127.0.0.1:4200', (error, value) => {
			if (error) {
				return reject(error);
			}
			resolve(value);
		});
	});
	assert.equal(loopback, true);

	await assert.rejects(
		() => new Promise((resolve, reject) => {
			origin('https://evil.example', (error, value) => {
				if (error) {
					return reject(error);
				}
				resolve(value);
			});
		}),
		/origin not allowed/
	);
});

test('dev default secret applies only in development and test', () => {
	assert.equal(loadConfig({ NODE_ENV: 'test' }).hermesSecret, 'hermes-dev-secret');
	assert.equal(loadConfig({ NODE_ENV: 'development' }).hermesSecret, 'hermes-dev-secret');
});

test('other NODE_ENV values require a non-default secret', () => {
	for (const nodeEnv of ['staging', 'qa']) {
		assert.throws(() => loadConfig({ NODE_ENV: nodeEnv }), /HERMES_SECRET is required/);
		assert.throws(
			() => loadConfig({ NODE_ENV: nodeEnv, HERMES_SECRET: 'hermes-dev-secret' }),
			/must not be the development default/
		);
		assert.equal(loadConfig({ NODE_ENV: nodeEnv, HERMES_SECRET: 'real' }).hermesSecret, 'real');
	}
	assert.throws(
		() => loadConfig({ NODE_ENV: 'production', HERMES_SECRET: 'hermes-dev-secret', CORS_ORIGIN: 'https://x' }),
		/must not be the development default/
	);
});

test('service identity is off without a credential file and reads its env when set', () => {
	assert.equal(loadConfig({}).identity.credentialFile, null);
	assert.equal(loadConfig({}).identity.enrollmentToken, null);

	const { identity } = loadConfig({
		HERMES_CREDENTIAL_FILE: '/var/lib/hermes/credential.json',
		GAIA_ENROLLMENT_TOKEN: 'one-use',
		HERMES_SERVICE_NAME: 'Hermes prod',
		HERMES_ENROLLMENT_POLL_MS: '2000',
		HERMES_SECRET_ROTATION_MS: 'not-a-number'
	});
	assert.equal(identity.credentialFile, '/var/lib/hermes/credential.json');
	assert.equal(identity.enrollmentToken, 'one-use');
	assert.equal(identity.serviceName, 'Hermes prod');
	assert.equal(identity.pollIntervalMs, 2000);
	assert.equal(identity.rotationIntervalMs, 7 * 24 * 60 * 60 * 1000);
});

test('schedules are on by default with the allowlist intervals, and off with HERMES_SCHEDULES=off', () => {
	assert.deepEqual(loadConfig({}).schedules, { enabled: true, list: [{ name: 'docs.reconcile', intervalSeconds: 3600 }] });
	assert.equal(loadConfig({ HERMES_SCHEDULES: 'off' }).schedules.enabled, false);
	assert.equal(loadConfig({ HERMES_SCHEDULES: ' OFF ' }).schedules.enabled, false);
});

test('HERMES_SCHEDULE_INTERVALS sets an interval per name and a bad entry stops the start', () => {
	assert.deepEqual(
		loadConfig({ HERMES_SCHEDULE_INTERVALS: 'docs.reconcile=7200' }).schedules.list,
		[{ name: 'docs.reconcile', intervalSeconds: 7200 }]
	);
	assert.throws(() => loadConfig({ HERMES_SCHEDULE_INTERVALS: 'docs.unknown=3600' }), /unknown schedule "docs.unknown"/);
	assert.throws(() => loadConfig({ HERMES_SCHEDULE_INTERVALS: 'docs.reconcile=60' }), /whole multiple of 3600/);
	assert.throws(() => loadConfig({ HERMES_SCHEDULE_INTERVALS: 'docs.reconcile' }), /must be name=seconds/);
});

test('HERMES_SCHEDULES=off does not read the intervals, and a name given twice or an inherited name is refused', () => {
	assert.deepEqual(loadConfig({ HERMES_SCHEDULES: 'off', HERMES_SCHEDULE_INTERVALS: 'nonsense' }).schedules, { enabled: false, list: [] });
	assert.throws(() => loadConfig({ HERMES_SCHEDULE_INTERVALS: 'docs.reconcile=3600,docs.reconcile=7200' }), /more than once/);
	assert.throws(() => loadConfig({ HERMES_SCHEDULE_INTERVALS: 'constructor=3600' }), /unknown schedule "constructor"/);
});

test('telemetry is off by default and takes its endpoint and environment from env', () => {
	const off = loadConfig({}).telemetry;
	assert.deepEqual(off, { otlpEndpoint: null, serviceName: 'hermes', environment: 'development', exportIntervalMs: 15000 });

	const on = loadConfig({
		NODE_ENV: 'test',
		OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318',
		DEPLOYMENT_ENVIRONMENT: 'local',
		OTEL_METRIC_EXPORT_INTERVAL: '5000'
	}).telemetry;
	assert.deepEqual(on, { otlpEndpoint: 'http://otel-collector:4318', serviceName: 'hermes', environment: 'local', exportIntervalMs: 5000 });
	assert.equal(loadConfig({ NODE_ENV: 'test' }).telemetry.environment, 'test');
});
