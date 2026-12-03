const { SCHEDULE_ALLOWLIST } = require('../contract/schedules');

/**
 * This function parses HERMES_SCHEDULE_INTERVALS (`name=seconds,name=seconds`)
 * into an interval per schedule name. A malformed entry or a name given twice
 * throws, so Hermes does not start with a schedule config it cannot read.
 *
 * @method parseScheduleIntervals
 * @param {String} value Raw env value
 * @returns {Object<String, Number>} Interval in seconds per name
 * @public
 */
function parseScheduleIntervals(value) {
	const intervals = Object.create(null);
	for (const entry of String(value || '').split(',').map((part) => part.trim()).filter(Boolean)) {
		const match = entry.match(/^([^=\s]+)\s*=\s*(\d+)$/);
		if (!match) {
			throw new Error(`HERMES_SCHEDULE_INTERVALS entry "${entry}" must be name=seconds`);
		}
		if (match[1] in intervals) {
			throw new Error(`HERMES_SCHEDULE_INTERVALS names "${match[1]}" more than once`);
		}
		intervals[match[1]] = Number.parseInt(match[2], 10);
	}
	return intervals;
}

/**
 * This function resolves the schedules Hermes runs: every allowlisted name
 * with its default interval, or the interval configured for it. A configured
 * interval must be a whole multiple of the default, so every slot Hermes
 * posts is still on the interval Gaia checks; an unknown name or any other
 * interval throws, so a bad config stops Hermes at start.
 *
 * @method resolveSchedules
 * @param {Object<String, Number>} [overrides] Interval in seconds per name
 * @returns {Array<{name: String, intervalSeconds: Number}>}
 * @public
 */
function resolveSchedules(overrides = {}) {
	for (const [name, intervalSeconds] of Object.entries(overrides)) {
		const schedule = Object.hasOwn(SCHEDULE_ALLOWLIST, name) ? SCHEDULE_ALLOWLIST[name] : null;
		if (!schedule) {
			throw new Error(`unknown schedule "${name}"; known schedules: ${Object.keys(SCHEDULE_ALLOWLIST).join(', ')}`);
		}
		if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0 || intervalSeconds % schedule.intervalSeconds !== 0) {
			throw new Error(`schedule "${name}" interval must be a whole multiple of ${schedule.intervalSeconds} seconds`);
		}
	}
	return Object.entries(SCHEDULE_ALLOWLIST).map(([name, schedule]) => ({
		name,
		intervalSeconds: Object.hasOwn(overrides, name) ? overrides[name] : schedule.intervalSeconds
	}));
}

/**
 * This function reads the schedule config from the environment: off with
 * `HERMES_SCHEDULES=off` (the intervals are then not read at all), otherwise
 * every allowlisted schedule with its interval.
 *
 * @method loadScheduleConfig
 * @param {Object} env Environment
 * @returns {{enabled: Boolean, list: Array<{name: String, intervalSeconds: Number}>}}
 * @public
 */
function loadScheduleConfig(env) {
	if (String(env.HERMES_SCHEDULES || '').trim().toLowerCase() === 'off') {
		return { enabled: false, list: [] };
	}
	return { enabled: true, list: resolveSchedules(parseScheduleIntervals(env.HERMES_SCHEDULE_INTERVALS)) };
}

module.exports = { parseScheduleIntervals, resolveSchedules, loadScheduleConfig };
