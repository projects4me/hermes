const test = require('node:test');
const assert = require('node:assert/strict');
const { ClockHeartbeat } = require('../../src/clock/heartbeat');
const { createClockHeartbeat } = require('../../src/clock/heartbeat-factory');
const { GaiaHttpError } = require('../../src/auth/gaia-http');

const TOKEN = 'service-token-secret';
const GAIA = { name: 'gaia', url: 'http://gaia.test/api/v1/clocktick', intervalSeconds: 1, timeoutMs: 500 };

/**
 * A fake clock with setTimeout/clearTimeout: `advance(ms)` moves time and
 * runs every timer that falls due, in order.
 */
function fakeClock(startMs) {
	let now = startMs;
	let seq = 0;
	const pending = new Map();
	return {
		now: () => now,
		timers: {
			setTimeout(fn, ms) {
				seq += 1;
				pending.set(seq, { at: now + ms, fn });
				return seq;
			},
			clearTimeout(id) {
				pending.delete(id);
			}
		},
		pending,
		/** Steps the wall clock; pending timers keep their delays, like Node's. */
		step(ms) {
			now += ms;
			for (const timer of pending.values()) {
				timer.at += ms;
			}
		},
		async advance(ms) {
			const until = now + ms;
			for (;;) {
				const due = [...pending.entries()]
					.filter(([, timer]) => timer.at <= until)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) {
					break;
				}
				pending.delete(due[0]);
				now = due[1].at;
				due[1].fn();
				await new Promise((resolve) => setImmediate(resolve));
			}
			now = until;
		}
	};
}

function captureLogger() {
	const lines = [];
	return {
		lines,
		debug: (line) => lines.push(`debug ${line}`),
		info: (line) => lines.push(`info ${line}`),
		warn: (line) => lines.push(`warn ${line}`),
		error: (line) => lines.push(`error ${line}`)
	};
}

function stubClient(answer = async () => {}) {
	const posted = [];
	return {
		posted,
		async postTick(subscriber, tick, accessToken) {
			posted.push({ ...tick, url: subscriber.url, accessToken });
			return answer(tick);
		}
	};
}

function heartbeat({ clock, client, logger = captureLogger(), getAccessToken = () => TOKEN, subscribers = [GAIA], timers = clock.timers }) {
	return new ClockHeartbeat({ subscribers, client, getAccessToken, logger, now: clock.now, timers });
}

test('ticks on each wall-clock boundary with an increasing sequence, Hermes time and the interval', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T17:59:59.400Z'));
	const client = stubClient();
	heartbeat({ clock, client }).start();

	await clock.advance(599);
	assert.equal(client.posted.length, 0);
	await clock.advance(1);
	await clock.advance(2000);

	assert.deepEqual(client.posted, [1, 2, 3].map((sequence) => ({
		subscriber: 'gaia',
		sequence,
		at: new Date(Date.parse('2026-12-14T18:00:00Z') + (sequence - 1) * 1000).toISOString(),
		intervalSeconds: 1,
		url: GAIA.url,
		accessToken: TOKEN
	})));
});

test('a longer interval ticks only on its own boundaries', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:03Z'));
	const client = stubClient();
	heartbeat({ clock, client, subscribers: [{ ...GAIA, intervalSeconds: 5 }] }).start();

	await clock.advance(11000);

	assert.deepEqual(client.posted.map((t) => t.at), ['2026-12-14T18:00:05.000Z', '2026-12-14T18:00:10.000Z']);
	assert.deepEqual(client.posted.map((t) => [t.sequence, t.intervalSeconds]), [[1, 5], [2, 5]]);
});

test('a failure or timeout is logged without the token and never retried; later ticks still go out', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:00.500Z'));
	const logger = captureLogger();
	let calls = 0;
	const client = stubClient(async () => {
		calls += 1;
		if (calls === 1) {
			throw new GaiaHttpError('gaia clock tick 500', 500);
		}
		if (calls === 2) {
			throw new GaiaHttpError('gaia clock tick failed: ETIMEDOUT');
		}
	});
	heartbeat({ clock, client, logger }).start();

	await clock.advance(3000);

	assert.deepEqual(client.posted.map((t) => t.sequence), [1, 2, 3]);
	assert.ok(logger.lines.includes('warn Hermes clock gaia #1: failed, gaia 500'));
	assert.ok(logger.lines.includes('warn Hermes clock gaia #2: failed, gaia no answer'));
	assert.ok(logger.lines.includes('debug Hermes clock gaia #3: delivered'));
	assert.ok(logger.lines.every((line) => !line.includes(TOKEN)));
});

test('a boundary is skipped and logged while the previous tick is still in flight', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:00.500Z'));
	const logger = captureLogger();
	const answers = [];
	const client = stubClient(() => new Promise((resolve) => answers.push(resolve)));
	heartbeat({ clock, client, logger }).start();

	await clock.advance(2500);
	assert.deepEqual(client.posted.map((t) => t.sequence), [1]);
	assert.ok(logger.lines.includes('warn Hermes clock gaia #2: skipped, previous tick still in flight'));
	assert.ok(logger.lines.includes('warn Hermes clock gaia #3: skipped, previous tick still in flight'));

	answers.shift()();
	await new Promise((resolve) => setImmediate(resolve));
	await clock.advance(1000);

	assert.deepEqual(client.posted.map((t) => t.sequence), [1, 4]);
});

test('a tick without a token yet is skipped, and the next one goes out', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:00.500Z'));
	const logger = captureLogger();
	const client = stubClient();
	let token = null;
	heartbeat({ clock, client, logger, getAccessToken: () => token }).start();

	await clock.advance(1000);
	token = TOKEN;
	await clock.advance(1000);

	assert.deepEqual(client.posted.map((t) => t.sequence), [2]);
	assert.ok(logger.lines.includes('warn Hermes clock gaia #1: skipped, no service token yet'));
});

test('a throwing token getter is logged and never leaves a tick in flight', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:00.500Z'));
	const logger = captureLogger();
	const client = stubClient();
	let calls = 0;
	heartbeat({ clock, client, logger, getAccessToken: () => {
		calls += 1;
		if (calls === 1) {
			throw new Error('store unreadable');
		}
		return TOKEN;
	} }).start();

	await clock.advance(2000);

	assert.ok(logger.lines.includes('warn Hermes clock gaia #1: failed, gaia no answer'));
	assert.deepEqual(client.posted.map((t) => t.sequence), [2]);
});

test('each subscriber has its own sequence and in-flight slot', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:00.500Z'));
	const answers = [];
	const client = stubClient((tick) => (tick.subscriber === 'slow' ? new Promise((resolve) => answers.push(resolve)) : undefined));
	heartbeat({ clock, client, subscribers: [GAIA, { ...GAIA, name: 'slow', url: 'http://slow.test/tick' }] }).start();

	await clock.advance(2000);

	assert.deepEqual(client.posted.filter((t) => t.subscriber === 'gaia').map((t) => t.sequence), [1, 2]);
	assert.deepEqual(client.posted.filter((t) => t.subscriber === 'slow').map((t) => t.sequence), [1]);
});

test('a timer that fires early does not tick the same boundary twice', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:00.500Z'));
	const client = stubClient();
	const early = {
		setTimeout: (fn, ms) => clock.timers.setTimeout(fn, Math.max(0, ms - 1)),
		clearTimeout: clock.timers.clearTimeout
	};
	heartbeat({ clock, client, timers: early }).start();

	await clock.advance(2000);

	assert.deepEqual(client.posted.map((t) => t.sequence), [1, 2]);
});

test('a backward wall-clock step keeps ticking on the new boundaries instead of waiting', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:00.500Z'));
	const client = stubClient();
	heartbeat({ clock, client }).start();
	await clock.advance(1000);

	clock.step(-3600 * 1000);
	await clock.advance(4000);

	assert.deepEqual(client.posted.map((t) => t.sequence), [1, 2, 3, 4, 5]);
	assert.equal(client.posted[4].at, '2026-12-14T17:00:05.000Z');
});

test('stop cancels the pending ticks, and a restart numbers from 1 again', async () => {
	const clock = fakeClock(Date.parse('2026-12-14T18:00:00.500Z'));
	const client = stubClient();
	const clockHeartbeat = heartbeat({ clock, client });
	clockHeartbeat.start();
	await clock.advance(2000);
	clockHeartbeat.stop();

	await clock.advance(3000);
	assert.equal(clock.pending.size, 0);
	assert.deepEqual(client.posted.map((t) => t.sequence), [1, 2]);

	clockHeartbeat.start();
	await clock.advance(1000);
	assert.deepEqual(client.posted.map((t) => t.sequence), [1, 2, 1]);
});

test('the factory turns the clock off without a service identity or with HERMES_CLOCK=off', () => {
	const identity = { getAccessToken: () => TOKEN };
	const logger = captureLogger();

	assert.equal(createClockHeartbeat({ clock: { enabled: true, subscribers: [GAIA] } }, null, logger), null);
	assert.equal(createClockHeartbeat({ clock: { enabled: false, subscribers: [] } }, identity, logger), null);
	assert.ok(createClockHeartbeat({ clock: { enabled: true, subscribers: [GAIA] } }, identity, logger) instanceof ClockHeartbeat);
});
