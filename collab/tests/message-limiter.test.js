const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageLimiter } = require('../src/intents/message-limiter');

function limiter(perSecond) {
	const clock = { now: 0 };
	return { clock, limiter: new MessageLimiter({ perSecond, now: () => clock.now }) };
}

test('a bucket of the rate allows a burst, then refills at the rate', () => {
	const { clock, limiter: bucket } = limiter(4);
	assert.equal([1, 2, 3, 4].every(() => bucket.take().allowed), true);
	const refused = bucket.take();
	assert.deepEqual({ allowed: refused.allowed, close: refused.close }, { allowed: false, close: false });
	assert.equal(refused.retryAfterMs, 250);
	clock.now = 250;
	assert.equal(bucket.take().allowed, true);
	assert.equal(bucket.take().allowed, false);
});

test('refusals that go on for 10 s ask to close, and a quiet second starts a new run', () => {
	const { clock, limiter: bucket } = limiter(1);
	bucket.take();
	let last;
	for (clock.now = 100; clock.now <= 9900; clock.now += 100) {
		last = bucket.take();
	}
	assert.equal(last.close, false);
	clock.now = 10100;
	assert.equal(bucket.take().close, true);
	clock.now = 12000;
	assert.equal(bucket.take().allowed, true);
	clock.now = 12100;
	assert.equal(bucket.take().close, false, 'a gap over half a second ended the run');
});

test('an agent only slightly over the rate, refused about once a second, is never closed', () => {
	const { clock, limiter: bucket } = limiter(20);
	let closed = false;
	// 21 frames per second against a rate of 20, for 30 s.
	for (clock.now = 0; clock.now <= 30000; clock.now += 1000 / 21) {
		closed = bucket.take().close || closed;
	}
	assert.equal(closed, false);
});
