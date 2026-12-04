/**
 * The `lease` and `lease.release` messages (contract §1.6). `lease` runs the
 * checks of §1.4 in order and the agent gets the first failure only.
 */
const { IntentError } = require('../intent-messages');
const { checkLeases, checkPending, checkReadSet, checkWriter } = require('../write-checks');
const { parseLease, parseLeaseId } = require('../lease-message');
const { LEASE_END_REASONS } = require('../lease-book');

/**
 * This function returns the handler of `lease`.
 *
 * @method createLeaseHandler
 * @param {Object} options
 * @param {Function} options.view function(Y.Doc) → the doc view (doc-view)
 * @param {Function} options.hasConnectedWriter function(documentName) → Boolean
 * @param {Object} options.leases LeaseBook
 * @param {{maxLeases: Number}} options.limits
 * @returns {Function} function({session, document, message, work}) → `{leaseId, editsLeft}`
 * @public
 */
function createLeaseHandler({ view, hasConnectedWriter, leases, limits }) {
	return function lease({ session, document, message, work }) {
		checkWriter(hasConnectedWriter(session.documentName));
		const { readSet, blockIds } = parseLease(message);
		checkReadSet({ readSet, targets: blockIds, blocks: view(document).blocks });
		checkLeases({ leases, session, targets: blockIds });
		checkPending({ open: work.leaseCount(), adding: 1, limit: limits.maxLeases, what: 'leases' });
		const granted = work.grantLease(blockIds);
		return { leaseId: granted.id, editsLeft: granted.editsLeft };
	};
}

/**
 * This function returns the handler of `lease.release`. Releasing a
 * stream's lease leaves the stream open.
 *
 * @method createLeaseReleaseHandler
 * @returns {Function} function({message, work}) → `{}`
 * @public
 */
function createLeaseReleaseHandler() {
	return function leaseRelease({ message, work }) {
		const leaseId = parseLeaseId(message);
		const held = work.ownLease(leaseId);
		if (held === null) {
			throw new IntentError('not_found', 'Unknown or ended lease', { leaseId });
		}
		work.endLease(held, LEASE_END_REASONS.released);
		return {};
	};
}

module.exports = { createLeaseHandler, createLeaseReleaseHandler };
