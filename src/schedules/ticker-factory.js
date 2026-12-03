const { ScheduleTicker } = require('./ticker');
const { createGaiaScheduleClient } = require('../auth/gaia-schedule-client');

/**
 * This function builds the schedule ticker from runtime config, or returns
 * null when schedules are off: `HERMES_SCHEDULES=off`, or no service identity
 * (no token to post ticks with, D-031).
 *
 * @method createScheduleTicker
 * @param {Object} config Runtime config from loadConfig
 * @param {Object|null} serviceIdentity Hermes' service identity (getAccessToken)
 * @param {Object} [logger] Logger with debug/info/warn
 * @returns {ScheduleTicker|null}
 * @public
 */
function createScheduleTicker(config, serviceIdentity, logger = console) {
	const schedules = config.schedules || {};
	if (!schedules.enabled || !serviceIdentity || !Array.isArray(schedules.list) || schedules.list.length === 0) {
		return null;
	}
	return new ScheduleTicker({
		schedules: schedules.list,
		client: createGaiaScheduleClient({ gaiaUrl: config.gaiaUrl }),
		getAccessToken: () => serviceIdentity.getAccessToken(),
		logger
	});
}

module.exports = { createScheduleTicker };
