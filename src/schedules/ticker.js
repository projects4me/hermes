const MAX_TIMER_MS = 2147483647;

/**
 * This function returns a tick's slot: the time cut down to the interval
 * (whole multiples of it since the Unix epoch), in UTC, to the second, for
 * example `2026-12-03T10:00:00Z`.
 *
 * @method slotAt
 * @param {Number} timeMs Time in ms since the epoch
 * @param {Number} intervalSeconds Interval in seconds
 * @returns {String} ISO 8601 UTC date and time
 * @public
 */
function slotAt(timeMs, intervalSeconds) {
	const intervalMs = intervalSeconds * 1000;
	const slotMs = Math.floor(timeMs / intervalMs) * intervalMs;
	return new Date(slotMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Hermes as Gaia's clock (D-031): at every interval boundary of each named
 * schedule it posts a tick for that slot. It knows names and intervals only,
 * never what Gaia does with a tick, and stores nothing.
 *
 * Fail open: a tick that cannot be posted (no token yet, Gaia down or
 * erroring) is logged with its name, slot and status only and skipped. There
 * is no retry or replay; the next tick covers it. A 409 is another replica
 * (or an earlier post) having recorded the slot already, logged at debug.
 *
 * @class ScheduleTicker
 * @public
 */
class ScheduleTicker {
	/**
	 * @param {Object} options
	 * @param {Array<{name: String, intervalSeconds: Number}>} options.schedules Resolved schedules
	 * @param {Object} options.client Gaia schedule gateway (postTick)
	 * @param {Function} options.getAccessToken Returns the service token or null
	 * @param {Object} [options.logger] Logger with debug/info/warn
	 * @param {Function} [options.now] Clock in ms
	 * @param {Object} [options.timers] setTimeout/clearTimeout
	 */
	constructor({ schedules, client, getAccessToken, logger = console, now = Date.now, timers = { setTimeout, clearTimeout } }) {
		this.schedules = schedules;
		this.client = client;
		this.getAccessToken = getAccessToken;
		this.logger = logger;
		this.now = now;
		this.timers = timers;
		this.handles = new Map();
		this.stopped = false;
	}

	/**
	 * This function arms a timer for the next slot of every schedule.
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
		for (const schedule of this.schedules) {
			this.armNext(schedule);
		}
		this.logger.info(`Hermes schedules on: ${this.schedules.map((s) => `${s.name} every ${s.intervalSeconds}s`).join(', ')}`);
	}

	/**
	 * This function cancels every pending timer.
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
	 * This function arms the timer for the first slot boundary after now, and
	 * after the slot just ticked, so a timer that fires a little early never
	 * ticks the same slot twice.
	 *
	 * @method armNext
	 * @param {Object} schedule
	 * @param {Number} [lastDueAt] Boundary just ticked, in ms
	 * @returns {void}
	 * @private
	 */
	armNext(schedule, lastDueAt = -Infinity) {
		const intervalMs = schedule.intervalSeconds * 1000;
		const dueAt = Math.max((Math.floor(this.now() / intervalMs) + 1) * intervalMs, lastDueAt + intervalMs);
		this.armAt(schedule, dueAt);
	}

	/**
	 * This function waits until `dueAt`, in steps no longer than the longest
	 * timer Node allows, then ticks that slot and arms the next one.
	 *
	 * @method armAt
	 * @param {Object} schedule
	 * @param {Number} dueAt Slot boundary in ms
	 * @returns {void}
	 * @private
	 */
	armAt(schedule, dueAt) {
		if (this.stopped) {
			return;
		}
		const delay = Math.max(0, dueAt - this.now());
		const handle = this.timers.setTimeout(() => {
			this.handles.delete(schedule.name);
			if (delay > MAX_TIMER_MS) {
				this.armAt(schedule, dueAt);
				return;
			}
			this.armNext(schedule, dueAt);
			this.tick(schedule.name, slotAt(dueAt, schedule.intervalSeconds));
		}, Math.min(delay, MAX_TIMER_MS));
		if (handle && typeof handle.unref === 'function') {
			handle.unref();
		}
		this.handles.set(schedule.name, handle);
	}

	/**
	 * This function posts one tick and logs the outcome; it never throws.
	 *
	 * @method tick
	 * @param {String} name Schedule name
	 * @param {String} slot ISO 8601 UTC slot
	 * @returns {Promise<void>}
	 * @public
	 */
	async tick(name, slot) {
		try {
			const accessToken = this.getAccessToken();
			if (!accessToken) {
				this.logger.warn(`Hermes schedule ${name} ${slot}: skipped, no service token yet`);
				return;
			}
			await this.client.postTick({ name, slot }, accessToken);
			this.debug(`Hermes schedule ${name} ${slot}: recorded`);
		} catch (error) {
			if (error && error.status === 409) {
				this.debug(`Hermes schedule ${name} ${slot}: already recorded (409)`);
				return;
			}
			const status = error && error.status ? error.status : 'no answer';
			this.logger.warn(`Hermes schedule ${name} ${slot}: skipped, Gaia ${status}`);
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

module.exports = { ScheduleTicker, slotAt };
