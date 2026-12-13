const test = require('node:test');
const assert = require('node:assert/strict');
const { createJsonLogger, withCorrelation } = require('../../src/telemetry/json-logger');

function capture() {
	const lines = [];
	const logger = createJsonLogger({
		write: (level, line) => lines.push({ level, line }),
		now: () => new Date('2026-12-13T10:00:00.000Z')
	});
	return { lines, logger, parsed: () => lines.map(({ line }) => JSON.parse(line)) };
}

test('each call writes one JSON object on one line with the base fields', () => {
	const { lines, logger, parsed } = capture();
	logger.info('published issue.created', { room: 'v1:intent:p:issue.created', subscribers: 2 });

	assert.equal(lines.length, 1);
	assert.equal(lines[0].line.includes('\n'), false);
	assert.deepEqual(parsed()[0], {
		ts: '2026-12-13T10:00:00.000Z',
		level: 'info',
		msg: 'published issue.created',
		service: 'hermes',
		correlation_id: null,
		room: 'v1:intent:p:issue.created',
		subscribers: 2
	});
});

test('warn and error keep their level; errors go to the error writer', () => {
	const { lines, logger } = capture();
	logger.warn('w');
	logger.error('e');
	assert.deepEqual(lines.map(({ level }) => level), ['warn', 'error']);
	assert.deepEqual(lines.map(({ line }) => JSON.parse(line).level), ['warn', 'error']);
});

test('a string, Error or other second argument becomes detail', () => {
	const { logger, parsed } = capture();
	logger.error('socket auth failed', 'introspection timed out');
	logger.error('store failed', new Error('EACCES'));
	logger.info('count', 3);
	assert.deepEqual(parsed().map((line) => line.detail), ['introspection timed out', 'EACCES', 3]);
});

test('denied keys are redacted at any depth, case-insensitively', () => {
	const { logger, parsed } = capture();
	logger.info('identity', {
		accessToken: 'abc',
		hermesSecret: 's3cr3t',
		Password: 'pw',
		apiKey: 'k',
		nested: { refresh_token: 'r', userId: 'user-1', list: [{ clientSecret: 'x', id: 1 }] }
	});
	const line = parsed()[0];
	assert.equal(line.accessToken, '[redacted]');
	assert.equal(line.hermesSecret, '[redacted]');
	assert.equal(line.Password, '[redacted]');
	assert.equal(line.apiKey, '[redacted]');
	assert.equal(line.nested.refresh_token, '[redacted]');
	assert.equal(line.nested.userId, 'user-1');
	assert.deepEqual(line.nested.list, [{ clientSecret: '[redacted]', id: 1 }]);
	assert.equal(JSON.stringify(line).includes('s3cr3t'), false);
});

test('only whole name words are denied, so keyboard or monkey are kept', () => {
	const { logger, parsed } = capture();
	logger.info('words', { keyboard: 'k', monkey: 'm', api_key: 'a', 'x-hermes-secret': 's' });
	const line = parsed()[0];
	assert.equal(line.keyboard, 'k');
	assert.equal(line.monkey, 'm');
	assert.equal(line.api_key, '[redacted]');
	assert.equal(line['x-hermes-secret'], '[redacted]');
});

test('a value that cannot be serialized still writes a line instead of throwing', () => {
	const { logger, parsed } = capture();
	assert.doesNotThrow(() => logger.info('big', { size: 10n }));
	const line = parsed()[0];
	assert.equal(line.msg, 'big');
	assert.equal(typeof line.log_error, 'string');
});

test('event payload contents are never logged', () => {
	const { logger, parsed } = capture();
	logger.info('event', { eventId: 'e-1', payload: { title: 'private' } });
	assert.equal(parsed()[0].payload, '[redacted]');
	assert.equal(JSON.stringify(parsed()[0]).includes('private'), false);
});

test('caller fields cannot replace ts, level, msg or service', () => {
	const { logger, parsed } = capture();
	logger.info('real', { level: 'error', msg: 'fake', service: 'other', ts: 'then' });
	const line = parsed()[0];
	assert.equal(line.level, 'info');
	assert.equal(line.msg, 'real');
	assert.equal(line.service, 'hermes');
	assert.equal(line.ts, '2026-12-13T10:00:00.000Z');
});

test('withCorrelation binds the correlation id to every line of the child', () => {
	const { logger, parsed } = capture();
	const child = withCorrelation(logger, '4bf92f3577b34da6a3ce929d0e0e4736');
	child.info('one');
	child.warn('two', { room: 'r' });
	logger.info('three');
	assert.deepEqual(parsed().map((line) => line.correlation_id), [
		'4bf92f3577b34da6a3ce929d0e0e4736',
		'4bf92f3577b34da6a3ce929d0e0e4736',
		null
	]);
});

test('withCorrelation returns the logger itself without an id or a child()', () => {
	const { logger } = capture();
	assert.equal(withCorrelation(logger, null), logger);
	const plain = { info() {}, error() {} };
	assert.equal(withCorrelation(plain, '4bf92f3577b34da6a3ce929d0e0e4736'), plain);
});
