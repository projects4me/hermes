const test = require('node:test');
const assert = require('node:assert/strict');
const { CLOCK_SUBSCRIBERS } = require('../../src/contract/clock');
const contract = require('../../src/contract');

test('the clock registry has Gaia only, ticked every second with a 500 ms timeout', () => {
	assert.deepEqual(Object.keys(CLOCK_SUBSCRIBERS), ['gaia']);
	assert.deepEqual(CLOCK_SUBSCRIBERS.gaia, { url: '{GAIA_URL}/api/v1/clocktick', intervalSeconds: 1, timeoutMs: 500 });
	assert.ok(Object.isFrozen(CLOCK_SUBSCRIBERS) && Object.isFrozen(CLOCK_SUBSCRIBERS.gaia));
	assert.equal(contract.CLOCK_SUBSCRIBERS, CLOCK_SUBSCRIBERS);
});
