/**
 * The leases agent sessions hold (contract §1.6), shared by every session of
 * the server so a session can be refused a block another session leased. It
 * only keeps the records: what ends a lease is decided by lease-watcher and
 * the handlers, and told to the agent by session-work.
 */
const { randomUUID } = require('node:crypto');

const LEASE_END_REASONS = Object.freeze({
	released: 'released',
	edits: 'edits',
	deleted: 'deleted',
	stopped: 'stopped',
	restored: 'restored',
	noWriter: 'no_writer'
});

/**
 * @class LeaseBook
 * @public
 */
class LeaseBook {
	constructor() {
		this.leases = new Map();
	}

	/**
	 * This function records a new lease.
	 *
	 * @method grant
	 * @param {Object} options
	 * @param {String} options.documentName
	 * @param {String} options.sessionId
	 * @param {Array<String>} options.blockIds The leased region
	 * @param {Number} options.edits Person edits that end it (`COLLAB_LEASE_EDITS`)
	 * @param {String|null} [options.streamId] The stream holding it, for a stream's lease
	 * @returns {{id: String, documentName: String, sessionId: String, blockIds: Array<String>, editsLeft: Number,
	 *   streamId: String|null}} The lease; `editsLeft` goes down as people edit the region
	 * @public
	 */
	grant({ documentName, sessionId, blockIds, edits, streamId = null }) {
		const lease = { id: randomUUID(), documentName, sessionId, blockIds: [...new Set(blockIds)], editsLeft: edits, streamId };
		this.leases.set(lease.id, lease);
		return lease;
	}

	/**
	 * @method get
	 * @param {String} leaseId
	 * @returns {Object|null} The lease, while it lasts
	 * @public
	 */
	get(leaseId) {
		return this.leases.get(leaseId) ?? null;
	}

	/**
	 * This function removes a lease.
	 *
	 * @method remove
	 * @param {String} leaseId
	 * @returns {Boolean} Whether the lease was there
	 * @public
	 */
	remove(leaseId) {
		return this.leases.delete(leaseId);
	}

	/**
	 * @method ofSession
	 * @param {String} sessionId
	 * @returns {Array<Object>} The leases the session holds, oldest first
	 * @public
	 */
	ofSession(sessionId) {
		return [...this.leases.values()].filter((lease) => lease.sessionId === sessionId);
	}

	/**
	 * This function finds a lease of another session on one of the blocks.
	 *
	 * @method heldByOther
	 * @param {String} documentName
	 * @param {Array<String>} blockIds
	 * @param {String} sessionId The session asking
	 * @returns {{sessionId: String, blockId: String}|null}
	 * @public
	 */
	heldByOther(documentName, blockIds, sessionId) {
		for (const lease of this.leases.values()) {
			if (lease.documentName !== documentName || lease.sessionId === sessionId) {
				continue;
			}
			const blockId = blockIds.find((candidate) => lease.blockIds.includes(candidate));
			if (blockId !== undefined) {
				return { sessionId: lease.sessionId, blockId };
			}
		}
		return null;
	}
}

module.exports = { LeaseBook, LEASE_END_REASONS };
