/**
 * The activity of one loaded doc for the watches (contract §1.11): watches
 * the doc's Yjs updates and reports, at most once per `intervalMs`, that a
 * person's update changed the accepted view (a block's accepted view or its
 * position), with the people who made the updates. Updates of agents and
 * restores move the baseline without being reported.
 */
const { classifyOrigin } = require('./feed-origin');

/**
 * @class ActivityMonitor
 * @public
 */
class ActivityMonitor {
	/**
	 * @param {Object} options
	 * @param {Y.Doc} options.document
	 * @param {String} options.docId
	 * @param {Function} options.view function(Y.Doc) → `{blocks}` (doc-view)
	 * @param {Number} options.intervalMs COLLAB_ACTIVITY_INTERVAL_MS
	 * @param {Function} options.onActivity function({docId, by, at})
	 * @param {Object} [options.timers] `setTimeout`, `clearTimeout`, `now`; a fake clock in tests
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ document, docId, view, intervalMs, onActivity, timers, logger = console }) {
		Object.assign(this, { document, docId, view, intervalMs, onActivity, logger });
		this.timers = timers ?? { setTimeout, clearTimeout, now: () => Date.now() };
		this.baseline = null;
		this.people = new Set();
		this.timer = null;
		this.lastFlushAt = null;
		this.listener = (_update, origin) => this.onUpdate(origin);
	}

	/**
	 * This function takes the doc's accepted view as the baseline and starts watching it.
	 *
	 * @method start
	 * @public
	 */
	start() {
		this.baseline = this.signature();
		this.document.on('update', this.listener);
	}

	/**
	 * @method stop
	 * @public
	 */
	stop() {
		this.document.off('update', this.listener);
		if (this.timer !== null) {
			this.timers.clearTimeout(this.timer);
			this.timer = null;
		}
	}

	/**
	 * @method isOn
	 * @param {Y.Doc} [document]
	 * @returns {Boolean} Whether the monitor watches that document object
	 * @public
	 */
	isOn(document) {
		return this.document === document;
	}

	/**
	 * @method onUpdate
	 * @param {*} origin Yjs transaction origin
	 * @private
	 */
	onUpdate(origin) {
		const { kind, userId } = classifyOrigin(origin, null);
		if (kind === 'person' && userId !== null) {
			this.people.add(userId);
		}
		if (this.timer === null) {
			const wait = this.lastFlushAt === null ? 0 : Math.max(0, this.lastFlushAt + this.intervalMs - this.timers.now());
			this.timer = this.timers.setTimeout(() => this.flush(), wait);
		}
	}

	/**
	 * This function compares the accepted view with the baseline and reports
	 * a change the batch's people made.
	 *
	 * @method flush
	 * @private
	 */
	flush() {
		this.timer = null;
		this.lastFlushAt = this.timers.now();
		const by = [...this.people];
		this.people.clear();
		let current;
		try {
			current = this.signature();
		} catch (error) {
			// The baseline stays; the next update compares again.
			this.logger.error(`collab: activity view failed (${error.name})`);
			return;
		}
		const changed = current !== this.baseline;
		this.baseline = current;
		if (changed && by.length > 0) {
			this.onActivity({ docId: this.docId, by, at: new Date(this.lastFlushAt).toISOString() });
		}
	}

	/**
	 * @method signature
	 * @returns {String} The blocks of the accepted view, in order, with their hashes
	 * @private
	 */
	signature() {
		return JSON.stringify(this.view(this.document).blocks.map(({ blockId, hash, parentId }) => [blockId, hash, parentId]));
	}
}

module.exports = { ActivityMonitor };
