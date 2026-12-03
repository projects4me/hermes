/**
 * The simulation's fake clock. It replaces the global setTimeout,
 * setInterval and Date, so the server's and the providers' timers (render
 * idle, save retry, Hocuspocus debounce, pings, reconnect back-off) run on
 * simulated time. It fires one timer at a time, in due order, and lets the
 * async work that timer started finish before the next one fires.
 *
 * Why not `node:test` mock.timers: the collab tests run on Node 18 (CI and
 * the test container), whose mock timers cannot mock Date and lose timers
 * set from inside a timer callback. This queue is small and behaves the
 * same on every Node version.
 */

// Captured before the clock is installed: draining uses the real setImmediate.
const realSetImmediate = globalThis.setImmediate;

const START = Date.parse('2026-01-01T00:00:00.000Z');

/**
 * This function returns a Date class whose "now" is the clock's time.
 *
 * @method simDate
 * @param {Function} RealDate
 * @param {Function} now Current simulated time in ms
 * @returns {Function}
 * @private
 */
function simDate(RealDate, now) {
	class SimDate extends RealDate {
		constructor(...args) {
			super(...(args.length ? args : [now()]));
		}

		static now() {
			return now();
		}
	}
	return SimDate;
}

/**
 * Fake clock of one simulation.
 *
 * @class Clock
 * @public
 */
class Clock {
	constructor() {
		this.time = START;
		this.timers = new Map();
		this.byId = new Map();
		this.sequence = 0;
		this.activity = 0;
		this.originals = null;
		// SIM_DEBUG=1 keeps where each pending timer was set, for `pendingTimeouts()`.
		this.debug = Boolean(process.env.SIM_DEBUG);
	}

	/**
	 * Replaces the global timers and Date. Call before the server and the
	 * providers are created.
	 *
	 * @method install
	 * @public
	 */
	install() {
		const { setTimeout, clearTimeout, setInterval, clearInterval, Date } = globalThis;
		this.originals = { setTimeout, clearTimeout, setInterval, clearInterval, Date };
		const clear = (timer) => this.clear(timer);
		Object.assign(globalThis, {
			setTimeout: (callback, ms, ...args) => this.add(callback, ms, args, false),
			setInterval: (callback, ms, ...args) => this.add(callback, ms, args, true),
			clearTimeout: clear,
			clearInterval: clear,
			Date: simDate(Date, () => this.time)
		});
	}

	/**
	 * Puts back the real timers and Date. Pending fake timers never fire.
	 *
	 * @method uninstall
	 * @public
	 */
	uninstall() {
		if (this.originals) {
			Object.assign(globalThis, this.originals);
			this.originals = null;
		}
		this.timers.clear();
		this.byId.clear();
	}

	/** Current simulated time in ms since the epoch. */
	now() {
		return this.time;
	}

	/**
	 * Adds a timer and returns its handle, which has the methods of a Node
	 * timer (code calls `unref()` on timers).
	 *
	 * @method add
	 * @private
	 */
	add(callback, ms, args, repeat) {
		const delay = Math.max(repeat ? 1 : 0, Number(ms) || 0);
		const id = ++this.sequence;
		const handle = {
			ref: () => handle,
			unref: () => handle,
			hasRef: () => true,
			refresh: () => {
				const entry = this.timers.get(handle);
				if (entry) {
					entry.due = this.time + delay;
					entry.order = ++this.sequence;
				}
				return handle;
			},
			[Symbol.toPrimitive]: () => id
		};
		this.timers.set(handle, {
			due: this.time + delay,
			order: id,
			callback,
			args,
			period: repeat ? delay : null,
			source: this.debug ? new Error('set here').stack.split('\n').slice(3, 9).join('\n') : undefined
		});
		this.byId.set(id, handle);
		this.activity += 1;
		return handle;
	}

	/**
	 * Clears a fake timer (by handle or id); a real timer set before the
	 * clock was installed is cleared for real.
	 *
	 * @method clear
	 * @private
	 */
	clear(timer) {
		const handle = typeof timer === 'number' ? this.byId.get(timer) : timer;
		if (handle && this.timers.delete(handle)) {
			this.byId.delete(Number(handle));
		} else if (timer && typeof timer === 'object' && !this.timers.has(timer) && this.originals) {
			this.originals.clearTimeout(timer);
		}
	}

	/**
	 * Marks async work that has no timer (an in-process Gaia answer), so
	 * `drain` keeps waiting while it moves.
	 *
	 * @method touch
	 * @public
	 */
	touch() {
		this.activity += 1;
	}

	/** The pending timer due first, as `[handle, entry]`; intervals only when asked. */
	first(includeIntervals = true) {
		let found;
		for (const pair of this.timers) {
			const entry = pair[1];
			if ((includeIntervals || entry.period === null)
				&& (!found || entry.due < found[1].due || (entry.due === found[1].due && entry.order < found[1].order))) {
				found = pair;
			}
		}
		return found;
	}

	/** When the next timeout is due, or undefined when none is pending (intervals run forever, so they do not count). */
	nextTimeout() {
		return this.first(false)?.[1].due;
	}

	/** When the next timeout or interval is due. */
	nextTimer() {
		return this.first()?.[1].due;
	}

	/** The pending timeouts: due time, and with SIM_DEBUG where they were set. */
	pendingTimeouts() {
		return [...this.timers.values()]
			.filter((entry) => entry.period === null)
			.map(({ due, source }) => ({ due, source }));
	}

	/**
	 * Lets the promises, ticks and in-process I/O that the last timer
	 * started run to the end, without moving the clock.
	 *
	 * @method drain
	 * @public
	 */
	async drain() {
		let seen;
		let rounds = 0;
		do {
			seen = this.activity;
			// The real setImmediate runs after every queued microtask and tick.
			await new Promise((resolve) => realSetImmediate(resolve));
			await new Promise((resolve) => realSetImmediate(resolve));
			rounds += 1;
		} while (seen !== this.activity && rounds < 100);
	}

	/**
	 * Moves the clock forward by `ms`, firing every timer due on the way, one
	 * at a time in due order, draining after each.
	 *
	 * @method advance
	 * @param {Number} ms
	 * @public
	 */
	async advance(ms) {
		const target = this.time + Math.max(0, ms);
		await this.drain();
		for (let next = this.first(); next && next[1].due <= target; next = this.first()) {
			const [handle, entry] = next;
			this.time = Math.max(this.time, entry.due);
			if (entry.period === null) {
				this.timers.delete(handle);
				this.byId.delete(Number(handle));
			} else {
				entry.due = this.time + entry.period;
				entry.order = ++this.sequence;
			}
			entry.callback(...entry.args);
			await this.drain();
		}
		this.time = target;
		await this.drain();
	}
}

module.exports = { Clock, START };
