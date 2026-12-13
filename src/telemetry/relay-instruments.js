const { countIntentRooms, connectedSocketCount } = require('../intents/room-debug');

/**
 * Observable counters read from the in-memory counters of src/metrics.js:
 * metric name, description, counter bucket, and the bucket field per
 * `result` attribute value (or a single `value` field without attributes).
 */
const COUNTERS = [
	{ name: 'p4m_hermes_auth_total', description: 'Socket handshake authentications by result', bucket: 'auth', results: { accepted: 'accepted', rejected: 'rejected', expired: 'expired' } },
	{ name: 'p4m_hermes_auth_cache_total', description: 'Session cache lookups by result', bucket: 'auth', results: { hit: 'cacheHits', miss: 'cacheMisses' } },
	{ name: 'p4m_hermes_intent_sets_total', description: 'intents:set calls by result', bucket: 'intents', results: { accepted: 'setsAccepted', rejected: 'setsRejected', stale_revision: 'staleRevisions' } },
	{ name: 'p4m_hermes_intents_total', description: 'Single intents by result', bucket: 'intents', results: { accepted: 'accepted', rejected: 'rejected' } },
	{ name: 'p4m_hermes_publish_total', description: 'POST /publish calls by result', bucket: 'publish', results: { accepted: 'accepted', rejected: 'rejected' } },
	{ name: 'p4m_hermes_publish_emitted_total', description: 'Events emitted to a room', bucket: 'publish', value: 'emitted' },
	{ name: 'p4m_hermes_publish_zero_subscribers_total', description: 'Events emitted to a room nobody had joined', bucket: 'publish', value: 'zeroSubscribers' },
	{ name: 'p4m_hermes_access_events_total', description: 'user.access.changed events handled', bucket: 'access', value: 'events' },
	{ name: 'p4m_hermes_access_sockets_total', description: 'Sockets handled by the access re-check, by result', bucket: 'access', results: { rechecked: 'socketsRechecked', disconnected: 'socketsDisconnected' } },
	{ name: 'p4m_hermes_access_intents_dropped_total', description: 'Intents dropped by the access re-check', bucket: 'access', value: 'intentsDropped' },
	{ name: 'p4m_hermes_access_failures_total', description: 'Access re-checks that failed', bucket: 'access', value: 'failures' }
];

/**
 * This function registers the relay's metrics on an OTel meter: the
 * in-memory counters as observable counters, plus gauges for connected
 * sockets and non-empty intent rooms. Values are read at collection time,
 * so the relay code keeps counting as it does today.
 *
 * @method registerRelayInstruments
 * @param {Object} meter OTel Meter
 * @param {Object} deps
 * @param {Object} deps.counters Counter buckets from createCounters
 * @param {Object} deps.io Socket.IO server
 * @returns {void}
 * @public
 */
function registerRelayInstruments(meter, { counters, io }) {
	for (const spec of COUNTERS) {
		const counter = meter.createObservableCounter(spec.name, { description: spec.description });
		counter.addCallback((result) => {
			const bucket = counters[spec.bucket];
			if (spec.value) {
				result.observe(bucket[spec.value]);
				return;
			}
			for (const [label, field] of Object.entries(spec.results)) {
				result.observe(bucket[field], { result: label });
			}
		});
	}

	meter.createObservableGauge('p4m_hermes_sockets_connected', { description: 'Connected sockets' })
		.addCallback((result) => result.observe(connectedSocketCount(io)));
	meter.createObservableGauge('p4m_hermes_rooms', { description: 'Non-empty intent rooms' })
		.addCallback((result) => result.observe(countIntentRooms(io)));
}

module.exports = { registerRelayInstruments, COUNTERS };
