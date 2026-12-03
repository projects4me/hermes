const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveSchedules } = require('../../src/schedules/schedule-config');
const { slotAt } = require('../../src/schedules/ticker');

test('the default schedules are the allowlist with its intervals', () => {
	assert.deepEqual(resolveSchedules(), [{ name: 'docs.reconcile', intervalSeconds: 3600 }]);
});

test('a configured interval that is a multiple of the default replaces it', () => {
	assert.deepEqual(resolveSchedules({ 'docs.reconcile': 7200 }), [{ name: 'docs.reconcile', intervalSeconds: 7200 }]);
});

test('an unknown name or an interval off the default is refused', () => {
	assert.throws(() => resolveSchedules({ 'docs.unknown': 3600 }), /unknown schedule "docs.unknown"/);
	assert.throws(() => resolveSchedules({ 'docs.reconcile': 1800 }), /whole multiple of 3600/);
	assert.throws(() => resolveSchedules({ 'docs.reconcile': 0 }), /whole multiple of 3600/);
});

test('slotAt cuts the time to the interval in UTC, to the second', () => {
	assert.equal(slotAt(Date.parse('2026-12-03T10:59:59.999Z'), 3600), '2026-12-03T10:00:00Z');
	assert.equal(slotAt(Date.parse('2026-12-03T10:00:00Z'), 3600), '2026-12-03T10:00:00Z');
	assert.equal(slotAt(Date.parse('2026-12-03T03:00:00Z'), 7200), '2026-12-03T02:00:00Z');
});
