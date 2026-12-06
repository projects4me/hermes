/**
 * The rejections a person's connection made in the last minute, so a
 * `decision.reason` from that connection can be matched to one (contract §2.3
 * "Rejection reason"). Each rejection takes one reason: `take` hands it out
 * once. Held in memory only; each entry is dropped when its window ends, so
 * the person's token is not kept past it.
 */

const REASON_WINDOW_MS = 60 * 1000;

/**
 * @class RecentRejections
 * @public
 */
class RecentRejections {
	/**
	 * @param {Object} [options]
	 * @param {Number} [options.windowMs] How long a rejection takes a reason
	 * @param {Function} [options.now] Clock
	 */
	constructor({ windowMs = REASON_WINDOW_MS, now = Date.now } = {}) {
		Object.assign(this, { windowMs, now });
		this.entries = new Map();
	}

	/**
	 * This function remembers one rejection.
	 *
	 * @method remember
	 * @param {Object} rejection
	 * @param {String} rejection.documentName
	 * @param {String} rejection.suggestionId
	 * @param {Object} rejection.connection The connection whose update rejected it
	 * @param {*} rejection.details What `take` returns
	 * @public
	 */
	remember({ documentName, suggestionId, connection, details }) {
		this.prune();
		const key = keyOf(documentName, suggestionId);
		this.forget(key);
		const timer = setTimeout(() => this.entries.delete(key), this.windowMs);
		timer.unref?.();
		this.entries.set(key, { connection, details, at: this.now(), timer });
	}

	/**
	 * This function hands out a rejection made by this connection within the window, once.
	 *
	 * @method take
	 * @param {Object} request
	 * @param {String} request.documentName
	 * @param {String} request.suggestionId
	 * @param {Object} request.connection
	 * @returns {*} The `details` remembered, or null
	 * @public
	 */
	take({ documentName, suggestionId, connection }) {
		this.prune();
		const key = keyOf(documentName, suggestionId);
		const entry = this.entries.get(key);
		if (!entry || entry.connection !== connection) {
			return null;
		}
		this.forget(key);
		return entry.details;
	}

	/**
	 * @method prune
	 * @private
	 */
	prune() {
		const oldest = this.now() - this.windowMs;
		for (const [key, entry] of this.entries) {
			if (entry.at < oldest) {
				this.forget(key);
			}
		}
	}

	/**
	 * @method forget
	 * @param {String} key
	 * @private
	 */
	forget(key) {
		const entry = this.entries.get(key);
		if (entry) {
			clearTimeout(entry.timer);
			this.entries.delete(key);
		}
	}
}

/**
 * @method keyOf
 * @param {String} documentName
 * @param {String} suggestionId
 * @returns {String}
 * @private
 */
function keyOf(documentName, suggestionId) {
	return JSON.stringify([documentName, suggestionId]);
}

module.exports = { REASON_WINDOW_MS, RecentRejections };
