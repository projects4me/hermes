const { sendGaiaRequest } = require('./gaia-http');

const SCHEDULE_TICK_PATH = '/api/v1/scheduletick';

/**
 * Gateway to Gaia's schedule tick resource (D-031, Gaia Schedules D-001). It
 * only maps a tick to HTTP; when to tick is `src/schedules/ticker.js`'s job.
 *
 * @method createGaiaScheduleClient
 * @param {Object} options
 * @param {String} options.gaiaUrl Gaia origin without a trailing slash
 * @param {Number} [options.timeoutMs] Request timeout
 * @returns {Object} The client
 * @public
 */
function createGaiaScheduleClient({ gaiaUrl, timeoutMs = 10000 }) {
	return {
		/**
		 * Records one tick. Gaia answers 201 for a new (name, slot) and 409
		 * for a slot already recorded; any non-2xx rejects with a
		 * GaiaHttpError carrying the status only.
		 *
		 * @method postTick
		 * @param {Object} tick
		 * @param {String} tick.name Schedule name
		 * @param {String} tick.slot ISO 8601 UTC slot
		 * @param {String} accessToken Hermes' service token
		 * @returns {Promise<void>}
		 */
		async postTick({ name, slot }, accessToken) {
			await sendGaiaRequest({
				method: 'POST',
				url: `${gaiaUrl}${SCHEDULE_TICK_PATH}`,
				headers: {
					Accept: 'application/json',
					'Content-Type': 'application/json',
					Authorization: `Bearer ${accessToken}`
				},
				body: JSON.stringify({ data: { type: 'scheduletick', attributes: { name, slot } } }),
				timeoutMs,
				label: 'schedule tick'
			});
		}
	};
}

module.exports = { createGaiaScheduleClient, SCHEDULE_TICK_PATH };
