/**
 * The shape of `lease` and `lease.release` (contract §1.6, §1.4 step 1).
 */
const { IntentError } = require('./intent-messages');
const { isShortString, parseReadSet } = require('./write-checks');

const MAX_LEASE_BLOCKS = 1000;

/**
 * @method parseLease
 * @param {Object} message
 * @returns {{readSet: Array<Object>, blockIds: Array<String>}} `blockIds` without repeats
 * @throws {IntentError} `bad_message`
 * @public
 */
function parseLease(message) {
	const readSet = parseReadSet(message.readSet);
	const { blockIds } = message;
	if (!Array.isArray(blockIds) || blockIds.length === 0 || blockIds.length > MAX_LEASE_BLOCKS || !blockIds.every((id) => isShortString(id))) {
		throw new IntentError('bad_message', `blockIds must be a list of 1 to ${MAX_LEASE_BLOCKS} block ids`);
	}
	return { readSet, blockIds: [...new Set(blockIds)] };
}

/**
 * @method parseLeaseId
 * @param {Object} message
 * @returns {String} The message's `leaseId`
 * @throws {IntentError} `bad_message`
 * @public
 */
function parseLeaseId(message) {
	if (!isShortString(message.leaseId)) {
		throw new IntentError('bad_message', 'leaseId must be the id of a lease');
	}
	return message.leaseId;
}

module.exports = { parseLease, parseLeaseId };
