const { ClockHeartbeat } = require('./heartbeat');
const { createClockTickClient } = require('../auth/clock-tick-client');

/**
 * This function builds the clock heartbeat from runtime config, or returns
 * null when the clock is off: `HERMES_CLOCK=off`, or no service identity (no
 * token to post ticks with, D-043).
 *
 * @method createClockHeartbeat
 * @param {Object} config Runtime config from loadConfig
 * @param {Object|null} serviceIdentity Hermes' service identity (getAccessToken)
 * @param {Object} [logger] Logger with debug/info/warn
 * @returns {ClockHeartbeat|null}
 * @public
 */
function createClockHeartbeat(config, serviceIdentity, logger = console) {
	const clock = config.clock || {};
	if (!clock.enabled || !serviceIdentity || !Array.isArray(clock.subscribers) || clock.subscribers.length === 0) {
		return null;
	}
	return new ClockHeartbeat({
		subscribers: clock.subscribers,
		client: createClockTickClient(),
		getAccessToken: () => serviceIdentity.getAccessToken(),
		logger
	});
}

module.exports = { createClockHeartbeat };
