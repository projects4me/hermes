const test = require('node:test');
const assert = require('node:assert/strict');
const { SCHEDULE_ALLOWLIST } = require('../../src/contract/schedules');
const { compareSchedules } = require('../../scripts/check-schedule-registry');

test('the allowlist starts with docs.reconcile every hour', () => {
	assert.deepEqual(SCHEDULE_ALLOWLIST['docs.reconcile'], { intervalSeconds: 3600 });
});

test('the registry check passes when names and intervals match', () => {
	assert.deepEqual(compareSchedules([{ name: 'docs.reconcile', interval: 3600 }]), []);
});

test('the registry check reports missing, extra and different intervals', () => {
	const allowlist = { a: { intervalSeconds: 60 }, b: { intervalSeconds: 60 } };
	const out = compareSchedules([{ name: 'a', interval: 120 }, { name: 'c', interval: 60 }], allowlist);
	assert.ok(out.some((l) => l.includes('missing in Hermes: c')));
	assert.ok(out.some((l) => l.includes('extra in Hermes (not in Gaia registry): b')));
	assert.ok(out.some((l) => l.includes('interval of a differs: Gaia 120s, Hermes 60s')));
});
