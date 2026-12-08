/**
 * Limits of agent sessions (contract §1.10): their defaults, and the subset
 * an agent is told in `ready` (§1.2).
 */

/** Time an agent has to send `hello` after the upgrade (§1.2). */
const DEFAULT_HELLO_TIMEOUT_MS = 5000;

const DEFAULT_AGENT_LIMITS = Object.freeze({
	sessionsPerDoc: 3,
	maxFrameBytes: 262144,
	messagesPerSecond: 20,
	maxChangesPerPropose: 50,
	streamApplyMs: 100,
	leaseEdits: 5,
	maxOpenSuggestions: 20,
	maxOpenNotes: 100,
	maxOpenStreams: 2,
	maxLeases: 5,
	feedIntervalMs: 250,
	feedBufferBytes: 1048576,
	watchSessions: 4,
	activityIntervalMs: 2000
});

/**
 * This function returns the `limits` object of a `ready` message.
 *
 * @method readyLimits
 * @param {Object} limits Agent limits, as DEFAULT_AGENT_LIMITS
 * @returns {Object} `maxFrameBytes`, `maxChangesPerPropose`, `maxStreamUpdatesPerSecond`, `leaseEdits`,
 *   `maxOpenSuggestions`, `maxOpenNotes`, `maxOpenStreams`, `maxLeases`
 * @public
 */
function readyLimits(limits) {
	return {
		maxFrameBytes: limits.maxFrameBytes,
		maxChangesPerPropose: limits.maxChangesPerPropose,
		maxStreamUpdatesPerSecond: Math.max(1, Math.floor(1000 / limits.streamApplyMs)),
		leaseEdits: limits.leaseEdits,
		maxOpenSuggestions: limits.maxOpenSuggestions,
		maxOpenNotes: limits.maxOpenNotes,
		maxOpenStreams: limits.maxOpenStreams,
		maxLeases: limits.maxLeases
	};
}

module.exports = { DEFAULT_AGENT_LIMITS, DEFAULT_HELLO_TIMEOUT_MS, readyLimits };
