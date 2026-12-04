/**
 * The leases and streams of one agent session (contract §1.5 `stream`,
 * §1.6), and how they end together: a lease that ends for any reason but
 * `released` removes the stream holding it, and the session's end removes its
 * streams and ends its leases (`stopped`). The agent is told each ended lease
 * with `lease.ended`; a stream closed by the agent (end, cancel) or found gone
 * frees its lease without it.
 */
const { leaseEndedFrame } = require('./intent-messages');
const { LEASE_END_REASONS } = require('./lease-book');
const { LeaseWatcher } = require('./lease-watcher');
const { SessionStreams } = require('./session-streams');
const { agentOrigin } = require('./attribution');

/**
 * @class SessionWork
 * @public
 */
class SessionWork {
	/**
	 * @param {Object} options
	 * @param {{id: String, documentName: String}} options.record The session
	 * @param {Y.Doc} options.document
	 * @param {Object} options.leases LeaseBook, shared by every session
	 * @param {{leaseEdits: Number, streamApplyMs: Number}} options.limits
	 * @param {Function} options.send function(frame) sends a JSON frame to the agent
	 * @param {Object} [options.streamTimers] `now`, `setTimer`, `clearTimer` of SessionStreams (tests)
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ record, document, leases, limits, send, streamTimers = {}, logger = console }) {
		Object.assign(this, { record, document, leases, limits, send, logger });
		this.streams = new SessionStreams({
			document, origin: agentOrigin(record.id), applyMs: limits.streamApplyMs, onClosed: (stream) => this.leases.remove(stream.leaseId), logger, ...streamTimers
		});
		this.watcher = new LeaseWatcher({ document, sessionId: record.id, leases, onEnd: (lease, reason) => this.endLease(lease, reason), logger });
		this.ended = false;
	}

	/**
	 * @method start
	 * @public
	 */
	start() {
		this.watcher.start();
	}

	/**
	 * @method leaseCount
	 * @returns {Number} Leases the session holds
	 * @public
	 */
	leaseCount() {
		return this.leases.ofSession(this.record.id).length;
	}

	/**
	 * This function grants the session a lease on blocks of its doc.
	 *
	 * @method grantLease
	 * @param {Array<String>} blockIds
	 * @param {String|null} [streamId] The stream the lease is for
	 * @returns {Object} The lease
	 * @public
	 */
	grantLease(blockIds, streamId = null) {
		const lease = this.leases.grant({
			documentName: this.record.documentName, sessionId: this.record.id, blockIds, edits: this.limits.leaseEdits, streamId
		});
		this.watcher.track();
		return lease;
	}

	/**
	 * @method ownLease
	 * @param {String} leaseId
	 * @returns {Object|null} The lease, when this session holds it
	 * @public
	 */
	ownLease(leaseId) {
		const lease = this.leases.get(leaseId);
		return lease !== null && lease.sessionId === this.record.id ? lease : null;
	}

	/**
	 * This function ends a lease and tells the agent. A stream holding it is
	 * removed, unless the agent released the lease.
	 *
	 * @method endLease
	 * @param {Object} lease
	 * @param {String} reason One of LEASE_END_REASONS
	 * @public
	 */
	endLease(lease, reason) {
		if (!this.leases.remove(lease.id)) {
			return;
		}
		this.send(leaseEndedFrame({ leaseId: lease.id, reason }));
		if (lease.streamId !== null && reason !== LEASE_END_REASONS.released) {
			this.streams.remove(lease.streamId);
		}
	}

	/**
	 * This function ends the session's work once: its leases end with `stopped`
	 * (first, so a stream's lease is reported before the stream closes) and its
	 * streams are removed.
	 *
	 * @method end
	 * @public
	 */
	end() {
		if (this.ended) {
			return;
		}
		this.ended = true;
		this.watcher.stop();
		for (const lease of this.leases.ofSession(this.record.id)) {
			this.safely(() => this.endLease(lease, LEASE_END_REASONS.stopped));
		}
		for (const streamId of this.streams.ids()) {
			this.safely(() => this.streams.remove(streamId));
		}
	}

	/**
	 * This function ends the session's open streams, each with `lease.ended`
	 * (`no_writer`), when nobody could save what they write.
	 *
	 * @method endStreams
	 * @public
	 */
	endStreams() {
		if (this.ended) {
			return;
		}
		for (const lease of this.leases.ofSession(this.record.id).filter((held) => held.streamId !== null)) {
			this.safely(() => this.endLease(lease, LEASE_END_REASONS.noWriter));
		}
	}

	/**
	 * This function runs one step of the session's end, so a failed stream
	 * removal does not stop the others.
	 *
	 * @method safely
	 * @param {Function} step
	 * @private
	 */
	safely(step) {
		try {
			step();
		} catch (error) {
			this.logger.error(`collab: agent session ${this.record.id} stream not removed (${error.name})`);
		}
	}
}

module.exports = { SessionWork };
