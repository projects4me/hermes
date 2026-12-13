const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, DEV_SECRET } = require('../src/config');
const { DEFAULT_AGENT_LIMITS } = require('../src/intents/agent-limits');

const LIMITS = { maxUpdateBytes: 512 * 1024, maxUpdatesPerSecond: 60, maxWriteBytes: 1024 * 1024 };

test('GAIA_URL is required and loses its trailing slash; the port defaults to 1234', () => {
	assert.deepEqual(loadConfig({ GAIA_URL: 'http://gaia:8080/' }), {
		gaiaUrl: 'http://gaia:8080', port: 1234, secret: DEV_SECRET, allowedOrigins: [], limits: LIMITS,
		timings: { versionIdleMs: 300000 },
		telemetry: { otlpEndpoint: null, serviceName: 'collab', environment: 'development', exportIntervalMs: 15000 },
		agentLimits: { ...DEFAULT_AGENT_LIMITS }
	});
	assert.equal(loadConfig({ GAIA_URL: 'https://gaia.test', COLLAB_PORT: '4321' }).port, 4321);
	assert.throws(() => loadConfig({}), /GAIA_URL/);
	assert.throws(() => loadConfig({ GAIA_URL: 'gaia:8080' }), /GAIA_URL/);
	assert.throws(() => loadConfig({ GAIA_URL: 'http://gaia', COLLAB_PORT: 'abc' }), /COLLAB_PORT/);
});

test('COLLAB_SECRET falls back to the development default only in development and test', () => {
	assert.equal(loadConfig({ GAIA_URL: 'http://gaia', NODE_ENV: 'test' }).secret, DEV_SECRET);
	assert.equal(loadConfig({ GAIA_URL: 'http://gaia', NODE_ENV: 'production', COLLAB_SECRET: 's3cret' }).secret, 's3cret');
	assert.throws(() => loadConfig({ GAIA_URL: 'http://gaia', NODE_ENV: 'production' }), /COLLAB_SECRET/);
	assert.throws(() => loadConfig({ GAIA_URL: 'http://gaia', NODE_ENV: 'staging', COLLAB_SECRET: DEV_SECRET }), /COLLAB_SECRET/);
});

test('allowed origins and limits are read from the environment', () => {
	const config = loadConfig({
		GAIA_URL: 'http://gaia',
		COLLAB_ALLOWED_ORIGINS: ' http://a.test , http://b.test,',
		COLLAB_MAX_UPDATE_BYTES: '1024',
		COLLAB_MAX_UPDATES_PER_SECOND: '10',
		COLLAB_MAX_WRITE_BYTES: '2048'
	});
	assert.deepEqual(config.allowedOrigins, ['http://a.test', 'http://b.test']);
	assert.deepEqual(config.limits, { maxUpdateBytes: 1024, maxUpdatesPerSecond: 10, maxWriteBytes: 2048 });
	assert.throws(() => loadConfig({ GAIA_URL: 'http://gaia', COLLAB_MAX_UPDATE_BYTES: '0' }), /COLLAB_MAX_UPDATE_BYTES/);
	assert.throws(() => loadConfig({ GAIA_URL: 'http://gaia', COLLAB_MAX_WRITE_BYTES: '-1' }), /COLLAB_MAX_WRITE_BYTES/);
});

test('COLLAB_VERSION_IDLE_MS is read from the environment and must be a positive integer', () => {
	assert.equal(loadConfig({ GAIA_URL: 'http://gaia', COLLAB_VERSION_IDLE_MS: '60000' }).timings.versionIdleMs, 60000);
	assert.throws(() => loadConfig({ GAIA_URL: 'http://gaia', COLLAB_VERSION_IDLE_MS: '0' }), /COLLAB_VERSION_IDLE_MS/);
	assert.throws(() => loadConfig({ GAIA_URL: 'http://gaia', COLLAB_VERSION_IDLE_MS: 'soon' }), /COLLAB_VERSION_IDLE_MS/);
});

test('agent session limits are read from the environment and must be positive integers', () => {
	const config = loadConfig({ GAIA_URL: 'http://gaia', COLLAB_AGENT_SESSIONS_PER_DOC: '1', COLLAB_AGENT_MAX_FRAME_BYTES: '4096', COLLAB_AGENT_MESSAGES_PER_SECOND: '5' });
	assert.equal(config.agentLimits.messagesPerSecond, 5);
	assert.equal(config.agentLimits.sessionsPerDoc, 1);
	assert.equal(config.agentLimits.maxFrameBytes, 4096);
	assert.equal(config.agentLimits.maxLeases, DEFAULT_AGENT_LIMITS.maxLeases);
	assert.throws(() => loadConfig({ GAIA_URL: 'http://gaia', COLLAB_AGENT_SESSIONS_PER_DOC: '0' }), /COLLAB_AGENT_SESSIONS_PER_DOC/);
});
