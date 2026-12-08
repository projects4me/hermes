/**
 * The change feed of one agent session (contract §1.7): watches the doc's
 * Yjs updates and sends the agent `changes`, coalesced to at most one per
 * `intervalMs`, with the origins of the batch. When the socket holds more than
 * `bufferBytes` unsent, the changes are dropped and a fresh `snapshot` follows
 * (with the next `seq`) once the socket has drained. Each block upsert carries
 * `by`: the people whose updates in the batch touched the block.
 */
const { changesFrame, snapshotFrame } = require('./intent-messages');
const { classifyOrigin } = require('./feed-origin');
const { BatchEditors } = require('./batch-editors');
const { diffViews, isEmptyDiff } = require('./view-diff');

const ORIGIN_ORDER = Object.freeze(['person', 'self', 'agent', 'restore']);

/**
 * @class ChangeFeed
 * @public
 */
class ChangeFeed {
	/**
	 * @param {Object} options
	 * @param {Y.Doc} options.document
	 * @param {String} options.sessionId The session the feed belongs to, for the `self` origin
	 * @param {Function} options.view function(Y.Doc) → `{blocks, suggestions, notes}` (doc-view)
	 * @param {Function} options.send function(frame) sends a JSON frame to the agent
	 * @param {Function} options.takeSeq function() → the next `seq` of the session
	 * @param {Function} options.bufferedBytes function() → bytes queued on the socket
	 * @param {Number} options.intervalMs COLLAB_FEED_INTERVAL_MS
	 * @param {Number} options.bufferBytes COLLAB_FEED_BUFFER_BYTES
	 * @param {Object} [options.timers] `setTimeout`, `clearTimeout`, `now`; a fake clock in tests
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ document, sessionId, view, send, takeSeq, bufferedBytes, intervalMs, bufferBytes, timers, logger = console }) {
		Object.assign(this, { document, sessionId, view, send, takeSeq, bufferedBytes, intervalMs, bufferBytes, logger });
		this.timers = timers ?? { setTimeout, clearTimeout, now: () => Date.now() };
		this.lastView = null;
		this.origins = new Set();
		this.editors = new BatchEditors(document);
		this.timer = null;
		this.lastSentAt = null;
		this.resync = false;
		this.listener = (_update, origin) => this.onUpdate(origin);
	}

	/**
	 * This function starts watching the doc.
	 *
	 * @method start
	 * @param {Object} view The view sent in the session's first `snapshot`
	 * @public
	 */
	start(view) {
		this.lastView = view;
		this.editors.start();
		this.document.on('update', this.listener);
	}

	/**
	 * This function stops watching the doc and drops what was waiting.
	 *
	 * @method stop
	 * @public
	 */
	stop() {
		this.document.off('update', this.listener);
		this.editors.stop();
		if (this.timer !== null) {
			this.timers.clearTimeout(this.timer);
			this.timer = null;
		}
	}

	/**
	 * @method onUpdate
	 * @param {*} origin Yjs transaction origin
	 * @private
	 */
	onUpdate(origin) {
		this.origins.add(classifyOrigin(origin, this.sessionId).kind);
		if (this.timer === null) {
			const wait = this.lastSentAt === null ? 0 : Math.max(0, this.lastSentAt + this.intervalMs - this.timers.now());
			this.schedule(wait);
		}
	}

	/**
	 * @method clearBatch
	 * @private
	 */
	clearBatch() {
		this.origins.clear();
		this.editors.clear();
	}

	/**
	 * @method withEditors
	 * @param {{blocks: Array<Object>}} diff
	 * @returns {Object} The diff with `by` on every block upsert
	 * @private
	 */
	withEditors(diff) {
		const blocks = diff.blocks.map((change) => (change.op === 'upsert'
			? { ...change, by: this.editors.of(change.blockId) }
			: change));
		return { ...diff, blocks };
	}

	/**
	 * @method schedule
	 * @param {Number} wait Milliseconds
	 * @private
	 */
	schedule(wait) {
		this.timer = this.timers.setTimeout(() => this.flush(), wait);
	}

	/**
	 * This function sends what changed since the last message: a `snapshot`
	 * when a resync is due, else a `changes` unless nothing changed.
	 *
	 * @method flush
	 * @private
	 */
	flush() {
		this.timer = null;
		if (this.bufferedBytes() > this.bufferBytes) {
			// A slow agent: drop what is queued (the diff is built later from the last view sent) and wait.
			this.resync = true;
			this.clearBatch();
			this.schedule(this.intervalMs);
			return;
		}
		let current;
		try {
			current = this.view(this.document);
		} catch (error) {
			// The next update tries again; the diff is still against the last view the agent has.
			this.logger.error(`collab: change feed view failed (${error.name})`);
			this.schedule(this.intervalMs);
			return;
		}
		if (this.resync) {
			this.resync = false;
			this.deliver(snapshotFrame(this.takeSeq(), current), current);
			return;
		}
		const diff = diffViews(this.lastView, current);
		const origin = ORIGIN_ORDER.filter((kind) => this.origins.has(kind));
		if (isEmptyDiff(diff)) {
			this.clearBatch();
			this.lastView = current;
			return;
		}
		// `by` is read from the batch here; deliver clears the batch after.
		this.deliver(changesFrame(this.takeSeq(), origin, this.withEditors(diff)), current);
	}

	/**
	 * @method deliver
	 * @param {String} frame
	 * @param {Object} current The view the frame brings the agent to
	 * @private
	 */
	deliver(frame, current) {
		this.lastView = current;
		this.lastSentAt = this.timers.now();
		this.clearBatch();
		this.send(frame);
	}
}

module.exports = { ChangeFeed };
