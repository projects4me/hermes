/**
 * The message rate of one agent session (contract §1.10): a token bucket of
 * `COLLAB_AGENT_MESSAGES_PER_SECOND` tokens, refilled at that rate, whose
 * burst is the same size. Every frame after `ready` takes one token. A
 * session that keeps being refused for LIMIT_CLOSE_MS is closed (§1.9).
 */

/** Refusals that follow each other within this time count as one run. */
const RUN_GAP_MS = 500;
/** Time of continuous refusals after which the session is closed. */
const LIMIT_CLOSE_MS = 10000;

/**
 * @class MessageLimiter
 * @public
 */
class MessageLimiter {
	/**
	 * @param {Object} options
	 * @param {Number} options.perSecond Tokens refilled per second, and the bucket size
	 * @param {Function} [options.now] function() → milliseconds
	 */
	constructor({ perSecond, now = Date.now }) {
		this.perSecond = perSecond;
		this.now = now;
		this.tokens = perSecond;
		this.refilledAt = now();
		this.runStart = null;
		this.lastRefusal = null;
	}

	/**
	 * This function takes one token for a frame.
	 *
	 * @method take
	 * @returns {{allowed: Boolean, retryAfterMs: Number, close: Boolean}} `retryAfterMs` is the time until a token
	 *   is free; `close` is true once refusals went on for 10 s
	 * @public
	 */
	take() {
		const now = this.now();
		this.tokens = Math.min(this.perSecond, this.tokens + ((now - this.refilledAt) / 1000) * this.perSecond);
		this.refilledAt = now;
		if (this.tokens >= 1) {
			this.tokens -= 1;
			return { allowed: true, retryAfterMs: 0, close: false };
		}
		if (this.lastRefusal === null || now - this.lastRefusal > RUN_GAP_MS) {
			this.runStart = now;
		}
		this.lastRefusal = now;
		return {
			allowed: false,
			retryAfterMs: Math.max(1, Math.ceil(((1 - this.tokens) / this.perSecond) * 1000)),
			close: now - this.runStart >= LIMIT_CLOSE_MS
		};
	}
}

module.exports = { MessageLimiter, LIMIT_CLOSE_MS };
