const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTraceparent, correlationIdFromPublish } = require('../../src/telemetry/trace-context');

const VALID = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

test('a valid traceparent gives its trace id, parent id and flags', () => {
	assert.deepEqual(parseTraceparent(VALID), {
		version: '00',
		traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
		parentId: '00f067aa0ba902b7',
		flags: '01'
	});
});

test('surrounding whitespace is ignored', () => {
	assert.equal(parseTraceparent(` ${VALID} `).traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
});

test('a later version may carry extra fields', () => {
	assert.equal(parseTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra').version, '01');
});

test('invalid values give null', () => {
	for (const value of [
		undefined,
		null,
		42,
		'',
		'garbage',
		'00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
		'00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01',
		'00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra',
		'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
		'00-00000000000000000000000000000000-00f067aa0ba902b7-01',
		'00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'
	]) {
		assert.equal(parseTraceparent(value), null, String(value));
	}
});

test('a publish takes its correlation id from the header, then meta.traceparent', () => {
	const header = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
	const meta = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
	assert.equal(correlationIdFromPublish(header, { meta: { traceparent: meta } }), '4bf92f3577b34da6a3ce929d0e0e4736');
	assert.equal(correlationIdFromPublish(undefined, { meta: { traceparent: meta } }), '0af7651916cd43dd8448eb211c80319c');
	assert.equal(correlationIdFromPublish('garbage', 'not an object'), null);
	assert.equal(correlationIdFromPublish(undefined, { meta: 'x' }), null);
});
