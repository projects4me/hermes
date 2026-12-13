/**
 * Clock subscriber registry (D-043): the services Hermes sends a heartbeat
 * to, with the tick URL, the interval in seconds and the request timeout in
 * ms. `{GAIA_URL}` in a URL is replaced with the configured Gaia origin.
 * Registration is static: adding a subscriber is a contract change (an ADR
 * entry here and the subscriber's tick resource, shipped together).
 * `HERMES_CLOCK_URLS` and `HERMES_CLOCK_INTERVALS` override the URL and the
 * interval per subscriber (`src/clock/clock-config.js`).
 */
const CLOCK_SUBSCRIBERS = Object.freeze({
	gaia: Object.freeze({ url: '{GAIA_URL}/api/v1/clocktick', intervalSeconds: 1, timeoutMs: 500 })
});

module.exports = { CLOCK_SUBSCRIBERS };
