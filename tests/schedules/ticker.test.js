const test = require('node:test');
const assert = require('node:assert/strict');
const { ScheduleTicker } = require('../../src/schedules/ticker');
const { createScheduleTicker } = require('../../src/schedules/ticker-factory');
const { GaiaHttpError } = require('../../src/auth/gaia-http');

const TOKEN = 'service-token-secret';
const HOUR = 3600 * 1000;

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
		async postTick(tick, accessToken) {
			posted.push({ ...tick, accessToken });
			return answer(tick);
		}
	};
}

function ticker({ clock, client, logger = captureLogger(), token = TOKEN, schedules = [{ name: 'docs.reconcile', intervalSeconds: 3600 }] }) {
	return new ScheduleTicker({
		schedules,
		client,
		getAccessToken: () => token,
		logger,
		now: clock.now,
		timers: clock.timers
	});
}

test('posts a tick at each interval boundary with the boundary as the slot', async () => {
	const clock = fakeClock(Date.parse('2026-12-03T09:59:30Z'));
	const client = stubClient();
	ticker({ clock, client }).start();

	await clock.advance(29 * 1000);
	assert.equal(client.posted.length, 0);
	await clock.advance(1000);
	await clock.advance(2 * HOUR);

	assert.deepEqual(client.posted.map((t) => t.slot), [
		'2026-12-03T10:00:00Z',
		'2026-12-03T11:00:00Z',
		'2026-12-03T12:00:00Z'
	]);
	assert.ok(client.posted.every((t) => t.name === 'docs.reconcile' && t.accessToken === TOKEN));
});

test('a longer configured interval ticks only on its own boundaries', async () => {
	const clock = fakeClock(Date.parse('2026-12-03T00:30:00Z'));
	const client = stubClient();
	ticker({ clock, client, schedules: [{ name: 'docs.reconcile', intervalSeconds: 7200 }] }).start();

	await clock.advance(4 * HOUR);

	assert.deepEqual(client.posted.map((t) => t.slot), ['2026-12-03T02:00:00Z', '2026-12-03T04:00:00Z']);
});

test('a Gaia failure is logged without the token and later ticks still go out', async () => {
	const clock = fakeClock(Date.parse('2026-12-03T09:30:00Z'));
	const logger = captureLogger();
	let calls = 0;
	const client = stubClient(async () => {
		calls += 1;
		if (calls === 1) {
			throw new GaiaHttpError('gaia schedule tick 500', 500);
		}
		if (calls === 2) {
			throw new GaiaHttpError('gaia schedule tick failed: ECONNREFUSED');
		}
	});
	ticker({ clock, client, logger }).start();

	await clock.advance(3 * HOUR);

	assert.equal(client.posted.length, 3);
	assert.ok(logger.lines.includes('warn Hermes schedule docs.reconcile 2026-12-03T10:00:00Z: skipped, Gaia 500'));
	assert.ok(logger.lines.includes('warn Hermes schedule docs.reconcile 2026-12-03T11:00:00Z: skipped, Gaia no answer'));
	assert.ok(logger.lines.includes('debug Hermes schedule docs.reconcile 2026-12-03T12:00:00Z: recorded'));
	assert.ok(logger.lines.every((line) => !line.includes(TOKEN)));
});

test('a duplicate slot (409) is logged at debug only', async () => {
	const clock = fakeClock(Date.parse('2026-12-03T09:30:00Z'));
	const logger = captureLogger();
	const client = stubClient(async () => {
		throw new GaiaHttpError('gaia schedule tick 409', 409);
	});
	ticker({ clock, client, logger }).start();

	await clock.advance(HOUR);

	assert.ok(logger.lines.includes('debug Hermes schedule docs.reconcile 2026-12-03T10:00:00Z: already recorded (409)'));
	assert.ok(!logger.lines.some((line) => line.startsWith('warn')));
});

test('a tick without a token yet is skipped, and the next one goes out', async () => {
	const clock = fakeClock(Date.parse('2026-12-03T09:30:00Z'));
	const logger = captureLogger();
	const client = stubClient();
	let token = null;
	new ScheduleTicker({
		schedules: [{ name: 'docs.reconcile', intervalSeconds: 3600 }],
		client,
		getAccessToken: () => token,
		logger,
		now: clock.now,
		timers: clock.timers
	}).start();

	await clock.advance(HOUR);
	token = TOKEN;
	await clock.advance(HOUR);

	assert.deepEqual(client.posted.map((t) => t.slot), ['2026-12-03T11:00:00Z']);
	assert.ok(logger.lines.includes('warn Hermes schedule docs.reconcile 2026-12-03T10:00:00Z: skipped, no service token yet'));
});

test('stop cancels the pending ticks', async () => {
	const clock = fakeClock(Date.parse('2026-12-03T09:30:00Z'));
	const client = stubClient();
	const t = ticker({ clock, client });
	t.start();
	t.stop();

	await clock.advance(3 * HOUR);

	assert.equal(client.posted.length, 0);
	assert.equal(clock.pending.size, 0);
});

test('an interval beyond the longest Node timer waits in steps and still ticks on its boundary', async () => {
	const intervalSeconds = 30 * 24 * 3600;
	const clock = fakeClock(1000);
	const client = stubClient();
	ticker({ clock, client, schedules: [{ name: 'docs.reconcile', intervalSeconds }] }).start();

	await clock.advance(intervalSeconds * 1000);

	assert.deepEqual(client.posted.map((t) => t.slot), [new Date(intervalSeconds * 1000).toISOString().replace('.000Z', 'Z')]);
});

test('the factory turns schedules off without a service identity or with HERMES_SCHEDULES=off', () => {
	const identity = { getAccessToken: () => TOKEN };
	const list = [{ name: 'docs.reconcile', intervalSeconds: 3600 }];
	const base = { gaiaUrl: 'http://gaia.test' };

	assert.equal(createScheduleTicker({ ...base, schedules: { enabled: true, list } }, null, captureLogger()), null);
	assert.equal(createScheduleTicker({ ...base, schedules: { enabled: false, list } }, identity, captureLogger()), null);
	assert.ok(createScheduleTicker({ ...base, schedules: { enabled: true, list } }, identity, captureLogger()) instanceof ScheduleTicker);
});

test('a timer that fires early does not tick the same slot twice', async () => {
	const clock = fakeClock(Date.parse('2026-12-03T09:30:00Z'));
	const client = stubClient();
	const early = {
		setTimeout: (fn, ms) => clock.timers.setTimeout(fn, Math.max(0, ms - 1)),
		clearTimeout: clock.timers.clearTimeout
	};
	new ScheduleTicker({
		schedules: [{ name: 'docs.reconcile', intervalSeconds: 3600 }],
		client,
		getAccessToken: () => TOKEN,
		logger: captureLogger(),
		now: clock.now,
		timers: early
	}).start();

	await clock.advance(2 * HOUR);

	assert.deepEqual(client.posted.map((t) => t.slot), ['2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z']);
});

test('a throwing token getter is logged and skipped, never rejected', async () => {
	const logger = captureLogger();
	const ticker = new ScheduleTicker({
		schedules: [{ name: 'docs.reconcile', intervalSeconds: 3600 }],
		client: { postTick: async () => assert.fail('must not post') },
		getAccessToken: () => { throw new Error('identity broke'); },
		logger
	});
	await ticker.tick('docs.reconcile', '2026-12-03T10:00:00Z');
	assert.ok(logger.lines.some((l) => l.startsWith('warn Hermes schedule docs.reconcile 2026-12-03T10:00:00Z: skipped')));
});

test('start() twice arms one timer per schedule', () => {
	const clock = fakeClock(Date.UTC(2026, 11, 3, 10, 30));
	const ticker = new ScheduleTicker({
		schedules: [{ name: 'docs.reconcile', intervalSeconds: 3600 }],
		client: { postTick: async () => {} },
		getAccessToken: () => TOKEN,
		logger: captureLogger(),
		now: clock.now,
		timers: clock.timers
	});
	ticker.start();
	ticker.start();
	assert.equal(clock.pending.size, 1);
	ticker.stop();
	assert.equal(clock.pending.size, 0);
});
