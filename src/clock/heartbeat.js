/**
 * Hermes as the platform's clock (D-043): at every interval boundary of each
 * registered subscriber it posts a heartbeat `{subscriber, sequence, at,
 * intervalSeconds}`. It knows subscribers and intervals only, never what a
 * subscriber does with a tick, and stores nothing.
 *
 * The sequence numbers the subscriber's boundaries since start (1, 2, …), so
 * a lower number tells the subscriber Hermes restarted and a gap tells it
 * ticks were skipped. Fire and forget: a tick that cannot be posted (no
 * token yet, subscriber down, erroring or slower than its timeout) is logged
 * with the subscriber, sequence and status only and never retried; the next
 * tick carries the news that time passed. At most one tick is in flight per
 * subscriber: a boundary that comes while the previous tick has not answered
 * is skipped and logged.
 *
 * @class ClockHeartbeat
 * @public
 */
class ClockHeartbeat {
	/**
	 * @param {Object} options
	 * @param {Array<{name: String, url: String, intervalSeconds: Number, timeoutMs: Number}>} options.subscribers Resolved subscribers
	 * @param {Object} options.client Clock tick gateway (postTick)
	 * @param {Function} options.getAccessToken Returns the service token or null
	 * @param {Object} [options.logger] Logger with debug/info/warn
	 * @param {Function} [options.now] Clock in ms
	 * @param {Object} [options.timers] setTimeout/clearTimeout
	 */
	constructor({ subscribers, client, getAccessToken, logger = console, now = Date.now, timers = { setTimeout, clearTimeout } }) {
		this.subscribers = subscribers;
		this.client = client;
		this.getAccessToken = getAccessToken;
		this.logger = logger;
		this.now = now;
		this.timers = timers;
		this.handles = new Map();
		this.state = new Map();
		this.stopped = false;
	}

	/**
	 * This function arms a timer for the next boundary of every subscriber.
	 * The sequences start again from 1.
	 *
	 * @method start
	 * @returns {void}
	 * @public
	 */
	start() {
		if (this.handles.size > 0) {
			return;
		}
		this.stopped = false;
		for (const subscriber of this.subscribers) {
			this.state.set(subscriber.name, { sequence: 0, inFlight: false });
			this.armNext(subscriber);
		}
		this.logger.info(`Hermes clock on: ${this.subscribers.map((s) => `${s.name} every ${s.intervalSeconds}s`).join(', ')}`);
	}

	/**
	 * This function cancels every pending timer. A tick already in flight
	 * finishes on its own.
	 *
	 * @method stop
	 * @returns {void}
	 * @public
	 */
	stop() {
		this.stopped = true;
		for (const handle of this.handles.values()) {
			this.timers.clearTimeout(handle);
		}
		this.handles.clear();
	}

	/**
	 * This function arms the timer for the first boundary after now, and
	 * after the boundary just ticked, so a timer that fires a little early
	 * never ticks the same boundary twice and drift does not accumulate. A
	 * backward wall-clock step re-aligns to the new time instead of waiting.
	 *
	 * @method armNext
	 * @param {Object} subscriber
	 * @param {Number} [lastDueAt] Boundary just ticked, in ms
	 * @returns {void}
	 * @private
	 */
	armNext(subscriber, lastDueAt = -Infinity) {
		if (this.stopped) {
			return;
		}
		const intervalMs = subscriber.intervalSeconds * 1000;
		const nextBoundary = (Math.floor(this.now() / intervalMs) + 1) * intervalMs;
		const afterLast = lastDueAt + intervalMs;
		// After the wall clock steps back by more than one interval, the
		// boundary just ticked lies in the future: forget it, or no tick
		// would go out until the clock caught up again.
		const dueAt = afterLast > nextBoundary + intervalMs ? nextBoundary : Math.max(nextBoundary, afterLast);
		const handle = this.timers.setTimeout(() => {
			this.handles.delete(subscriber.name);
			this.armNext(subscriber, dueAt);
			this.tick(subscriber);
		}, Math.max(0, dueAt - this.now()));
		if (handle && typeof handle.unref === 'function') {
			handle.unref();
		}
		this.handles.set(subscriber.name, handle);
	}

	/**
	 * This function numbers the next boundary and posts its tick, unless one
	 * is still in flight; it logs the outcome and never throws.
	 *
	 * @method tick
	 * @param {Object} subscriber Resolved subscriber
	 * @returns {Promise<void>}
	 * @public
	 */
	async tick(subscriber) {
		const state = this.state.get(subscriber.name);
		state.sequence += 1;
		const { sequence } = state;
		if (state.inFlight) {
			this.logger.warn(`Hermes clock ${subscriber.name} #${sequence}: skipped, previous tick still in flight`);
			return;
		}
		state.inFlight = true;
		try {
			const accessToken = this.getAccessToken();
			if (!accessToken) {
				this.logger.warn(`Hermes clock ${subscriber.name} #${sequence}: skipped, no service token yet`);
				return;
			}
			await this.client.postTick(subscriber, {
				subscriber: subscriber.name,
				sequence,
				at: new Date(this.now()).toISOString(),
				intervalSeconds: subscriber.intervalSeconds
			}, accessToken);
			this.debug(`Hermes clock ${subscriber.name} #${sequence}: delivered`);
		} catch (error) {
			const status = error && error.status ? error.status : 'no answer';
			this.logger.warn(`Hermes clock ${subscriber.name} #${sequence}: failed, ${subscriber.name} ${status}`);
		} finally {
			state.inFlight = false;
		}
	}

	/**
	 * This function logs at debug when the logger has it.
	 *
	 * @method debug
	 * @param {String} line Log line
	 * @returns {void}
	 * @private
	 */
	debug(line) {
		if (typeof this.logger.debug === 'function') {
			this.logger.debug(line);
		}
	}
}

module.exports = { ClockHeartbeat };
