const { sendGaiaRequest } = require('./gaia-http');

/**
 * Gateway to a clock subscriber's tick resource (D-043; Gaia's `clocktick`).
 * It only maps a tick to HTTP; when to tick is `src/clock/heartbeat.js`'s job.
 *
 * @method createClockTickClient
 * @returns {Object} The client
 * @public
 */
function createClockTickClient() {
	return {
		/**
		 * Sends one tick as a JSON:API create; the answer's body is ignored,
		 * so any 2xx (including 204) counts as delivered. Any non-2xx, the
		 * timeout (a deadline for the whole call, so a slow-drip answer cannot
		 * hold the tick open) or a network error rejects with a GaiaHttpError
		 * carrying the status only.
		 *
		 * @method postTick
		 * @param {Object} subscriber Resolved subscriber (url, timeoutMs)
		 * @param {Object} tick {subscriber, sequence, at, intervalSeconds}
		 * @param {String} accessToken Hermes' service token
		 * @returns {Promise<void>}
		 */
		async postTick({ url, timeoutMs }, tick, accessToken) {
			await sendGaiaRequest({
				method: 'POST',
				url,
				headers: {
					Accept: 'application/json',
					'Content-Type': 'application/json',
					Authorization: `Bearer ${accessToken}`
				},
				body: JSON.stringify({ data: { type: 'clocktick', attributes: tick } }),
				timeoutMs,
				deadlineMs: timeoutMs,
				expectBody: false,
				label: 'clock tick'
			});
		}
	};
}

module.exports = { createClockTickClient };
