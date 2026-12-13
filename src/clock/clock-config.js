const { CLOCK_SUBSCRIBERS } = require('../contract/clock');

const MAX_INTERVAL_SECONDS = 86400;

/**
 * This function parses a `name=value,name=value` env value into a value per
 * subscriber name. A malformed entry or a name given twice throws, so Hermes
 * does not start with a clock config it cannot read.
 *
 * @method parseEntries
 * @param {String} variable Env variable name, for the error message
 * @param {String} value Raw env value
 * @param {RegExp} pattern Entry pattern with the name and the value as groups
 * @param {String} shape Expected entry shape, for the error message
 * @returns {Object<String, String>} Raw value per name
 * @private
 */
function parseEntries(variable, value, pattern, shape) {
	const entries = Object.create(null);
	for (const entry of String(value || '').split(',').map((part) => part.trim()).filter(Boolean)) {
		const match = entry.match(pattern);
		if (!match) {
			throw new Error(`${variable} entry "${entry}" must be ${shape}`);
		}
		if (match[1] in entries) {
			throw new Error(`${variable} names "${match[1]}" more than once`);
		}
		entries[match[1]] = match[2];
	}
	return entries;
}

/**
 * This function parses HERMES_CLOCK_INTERVALS (`name=seconds,…`) into an
 * interval per subscriber name.
 *
 * @method parseClockIntervals
 * @param {String} value Raw env value
 * @returns {Object<String, Number>} Interval in seconds per name
 * @public
 */
function parseClockIntervals(value) {
	const raw = parseEntries('HERMES_CLOCK_INTERVALS', value, /^([^=\s]+)\s*=\s*(\d+)$/, 'name=seconds');
	const intervals = Object.create(null);
	for (const [name, seconds] of Object.entries(raw)) {
		intervals[name] = Number.parseInt(seconds, 10);
	}
	return intervals;
}

/**
 * This function parses HERMES_CLOCK_URLS (`name=url,…`) into a URL per
 * subscriber name.
 *
 * @method parseClockUrls
 * @param {String} value Raw env value
 * @returns {Object<String, String>} Tick URL per name
 * @public
 */
function parseClockUrls(value) {
	return parseEntries('HERMES_CLOCK_URLS', value, /^([^=\s]+)\s*=\s*(\S+)$/, 'name=url');
}

/**
 * This function throws when an override names a subscriber the registry
 * does not have.
 *
 * @method assertKnown
 * @param {Object} overrides Value per name
 * @param {String} variable Env variable name, for the error message
 * @returns {void}
 * @private
 */
function assertKnown(overrides, variable) {
	for (const name of Object.keys(overrides)) {
		if (!Object.hasOwn(CLOCK_SUBSCRIBERS, name)) {
			throw new Error(`${variable}: unknown clock subscriber "${name}"; known subscribers: ${Object.keys(CLOCK_SUBSCRIBERS).join(', ')}`);
		}
	}
}

/**
 * This function returns an absolute http(s) URL with no trailing slash, or
 * throws.
 *
 * @method tickUrl
 * @param {String} name Subscriber name
 * @param {String} url Candidate URL
 * @returns {String}
 * @private
 */
function tickUrl(name, url) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch (_error) {
		throw new Error(`clock subscriber "${name}" URL "${url}" is not an absolute URL`);
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(`clock subscriber "${name}" URL must be http or https`);
	}
	return url.replace(/\/$/, '');
}

/**
 * This function resolves the clock subscribers Hermes ticks: every
 * registered subscriber with its URL (`{GAIA_URL}` filled in) and interval,
 * or the ones configured for it. An unknown name, an interval outside 1 to
 * 86400 seconds or a URL that is not absolute http(s) throws, so a bad
 * config stops Hermes at start.
 *
 * @method resolveClockSubscribers
 * @param {String} gaiaUrl Gaia origin without a trailing slash
 * @param {Object} [overrides]
 * @param {Object<String, Number>} [overrides.intervals] Interval in seconds per name
 * @param {Object<String, String>} [overrides.urls] Tick URL per name
 * @returns {Array<{name: String, url: String, intervalSeconds: Number, timeoutMs: Number}>}
 * @public
 */
function resolveClockSubscribers(gaiaUrl, { intervals = {}, urls = {} } = {}) {
	assertKnown(intervals, 'HERMES_CLOCK_INTERVALS');
	assertKnown(urls, 'HERMES_CLOCK_URLS');
	for (const [name, intervalSeconds] of Object.entries(intervals)) {
		if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0 || intervalSeconds > MAX_INTERVAL_SECONDS) {
			throw new Error(`clock subscriber "${name}" interval must be 1 to ${MAX_INTERVAL_SECONDS} seconds`);
		}
	}
	return Object.entries(CLOCK_SUBSCRIBERS).map(([name, subscriber]) => ({
		name,
		url: tickUrl(name, Object.hasOwn(urls, name) ? urls[name] : subscriber.url.replace('{GAIA_URL}', gaiaUrl)),
		intervalSeconds: Object.hasOwn(intervals, name) ? intervals[name] : subscriber.intervalSeconds,
		timeoutMs: subscriber.timeoutMs
	}));
}

/**
 * This function reads the clock config from the environment: off with
 * `HERMES_CLOCK=off` (the overrides are then not read at all), otherwise
 * every registered subscriber with its URL and interval.
 *
 * @method loadClockConfig
 * @param {Object} env Environment
 * @param {String} gaiaUrl Gaia origin without a trailing slash
 * @returns {{enabled: Boolean, subscribers: Array<Object>}}
 * @public
 */
function loadClockConfig(env, gaiaUrl) {
	if (String(env.HERMES_CLOCK || '').trim().toLowerCase() === 'off') {
		return { enabled: false, subscribers: [] };
	}
	return {
		enabled: true,
		subscribers: resolveClockSubscribers(gaiaUrl, {
			intervals: parseClockIntervals(env.HERMES_CLOCK_INTERVALS),
			urls: parseClockUrls(env.HERMES_CLOCK_URLS)
		})
	};
}

module.exports = { parseClockIntervals, parseClockUrls, resolveClockSubscribers, loadClockConfig };
