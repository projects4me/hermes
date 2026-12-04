/**
 * Watches the doc for one agent session's leases (contract §1.6): after each
 * Yjs update it counts people's edits in the leased regions and ends the
 * leases the update ends (lease-edits). It reads the doc only while the
 * session holds a lease.
 */
const { classifyOrigin } = require('./feed-origin');
const { LEASE_END_REASONS } = require('./lease-book');
const { judgeUpdate, regionState } = require('./lease-edits');

/**
 * @class LeaseWatcher
 * @public
 */
class LeaseWatcher {
	/**
	 * @param {Object} options
	 * @param {Y.Doc} options.document
	 * @param {String} options.sessionId
	 * @param {Object} options.leases LeaseBook
	 * @param {Function} options.onEnd function(lease, reason) ends a lease
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ document, sessionId, leases, onEnd, logger = console }) {
		Object.assign(this, { document, sessionId, leases, onEnd, logger });
		this.state = null;
		this.listener = (_update, origin) => this.onUpdate(origin);
	}

	/**
	 * @method start
	 * @public
	 */
	start() {
		this.document.on('update', this.listener);
	}

	/**
	 * @method stop
	 * @public
	 */
	stop() {
		this.document.off('update', this.listener);
		this.state = null;
	}

	/**
	 * This function reads the region state a new lease is judged from; call it
	 * when a lease is granted.
	 *
	 * @method track
	 * @public
	 */
	track() {
		this.state = regionState(this.document);
	}

	/**
	 * @method onUpdate
	 * @param {*} origin Yjs transaction origin
	 * @private
	 */
	onUpdate(origin) {
		const leases = this.leases.ofSession(this.sessionId);
		if (leases.length === 0) {
			this.state = null;
			return;
		}
		try {
			const after = regionState(this.document);
			const before = this.state ?? after;
			this.state = after;
			const { kind, userId } = classifyOrigin(origin, this.sessionId);
			const verdicts = judgeUpdate({ leases, before, after, byPerson: kind === 'person' && userId !== null, byRestore: kind === 'restore' });
			for (const { lease, end, counted } of verdicts) {
				if (counted) {
					lease.editsLeft--;
				}
				const reason = end ?? (lease.editsLeft <= 0 ? LEASE_END_REASONS.edits : null);
				if (reason !== null) {
					this.onEnd(lease, reason);
				}
			}
		} catch (error) {
			this.logger.error(`collab: agent session ${this.sessionId} leases not checked (${error.name})`);
		}
	}
}

module.exports = { LeaseWatcher };
