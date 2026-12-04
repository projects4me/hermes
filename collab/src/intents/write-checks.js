/**
 * The checks every agent write shares (contract §1.4, §1.9), in the order the
 * server runs them: the read set's shape, every target in the read set, the
 * read set still fresh, every target existing, and the pending limits. The
 * write handlers (`propose`, `note`, `lease` and `stream.start`)
 * call them in that order, with their own content and conflict checks
 * between, so the agent gets the first failure only.
 */
const { IntentError } = require('./intent-messages');

const MAX_ID_LENGTH = 64;
const MAX_READ_SET = 1000;

/**
 * This function tells whether a value is a non-empty string of at most `max` characters.
 *
 * @method isShortString
 * @param {*} value
 * @param {Number} [max]
 * @returns {Boolean}
 * @public
 */
function isShortString(value, max = MAX_ID_LENGTH) {
	return typeof value === 'string' && value !== '' && value.length <= max;
}

/**
 * This function refuses a write while no person with write access is
 * connected (§1.2 "While connected"): nobody could save it.
 *
 * @method checkWriter
 * @param {Boolean} hasWriter
 * @throws {IntentError} `no_writer`
 * @public
 */
function checkWriter(hasWriter) {
	if (!hasWriter) {
		throw new IntentError('no_writer', 'No person with write access is connected to the doc');
	}
}

/**
 * This function checks the shape of a write's read set (§1.4, step 1).
 *
 * @method parseReadSet
 * @param {*} readSet The message's `readSet`
 * @returns {Array<{blockId: String, hash: String}>}
 * @throws {IntentError} `bad_message`
 * @public
 */
function parseReadSet(readSet) {
	if (!Array.isArray(readSet) || readSet.length === 0 || readSet.length > MAX_READ_SET) {
		throw new IntentError('bad_message', `readSet must be a list of 1 to ${MAX_READ_SET} blocks`);
	}
	return readSet.map((entry, index) => {
		if (!entry || !isShortString(entry.blockId) || !isShortString(entry.hash, 128)) {
			throw new IntentError('bad_message', `readSet[${index}] must have a blockId and a hash`);
		}
		return { blockId: entry.blockId, hash: entry.hash };
	});
}

/**
 * This function runs steps 2 to 4 of §1.4 against the doc's view: every
 * target is in the read set, every read-set block exists with the hash the
 * agent read, and every target exists.
 *
 * @method checkReadSet
 * @param {Object} options
 * @param {Array<{blockId: String, hash: String}>} options.readSet From parseReadSet
 * @param {Array<String>} options.targets Every block the write targets
 * @param {Array<Object>} options.blocks The `blocks` of the doc's view (doc-view)
 * @returns {Map<String, Object>} The view blocks by id
 * @throws {IntentError} `bad_message`, `stale` (`details.changed`), `unknown_block` (`details.blockIds`)
 * @public
 */
function checkReadSet({ readSet, targets, blocks }) {
	const read = new Set(readSet.map((entry) => entry.blockId));
	const unread = unique(targets.filter((blockId) => !read.has(blockId)));
	if (unread.length > 0) {
		throw new IntentError('bad_message', 'Every target block must be in the read set', { blockIds: unread });
	}
	const byId = new Map(blocks.map((block) => [block.blockId, block]));
	const changed = unique(readSet.filter((entry) => byId.get(entry.blockId)?.hash !== entry.hash).map((entry) => entry.blockId));
	if (changed.length > 0) {
		throw new IntentError('stale', 'Blocks changed since read', { changed });
	}
	const unknown = unique(targets.filter((blockId) => !byId.has(blockId)));
	if (unknown.length > 0) {
		throw new IntentError('unknown_block', 'A target block does not exist', { blockIds: unknown });
	}
	return byId;
}

/**
 * This function refuses a write that targets a block another agent session
 * leased (§1.4 step 6, §1.6). People are never refused by a lease.
 *
 * @method checkLeases
 * @param {Object} options
 * @param {Object} options.leases LeaseBook
 * @param {{id: String, documentName: String}} options.session
 * @param {Array<String>} options.targets Every block the write targets
 * @throws {IntentError} `lease_conflict`, `details.heldBy` (the session id) and `blockId`
 * @public
 */
function checkLeases({ leases, session, targets }) {
	const held = leases.heldByOther(session.documentName, targets, session.id);
	if (held !== null) {
		throw new IntentError('lease_conflict', 'Target is leased by another agent session', { heldBy: held.sessionId, blockId: held.blockId });
	}
}

/**
 * This function refuses a write that would take the session's open items
 * over their limit (§1.4 step 7).
 *
 * @method checkPending
 * @param {Object} options
 * @param {Number} options.open Items the session has open
 * @param {Number} options.adding Items the write adds
 * @param {Number} options.limit
 * @param {String} options.what What is counted, for the message: `suggestions`, `notes`…
 * @throws {IntentError} `too_many_pending`
 * @public
 */
function checkPending({ open, adding, limit, what }) {
	if (open + adding > limit) {
		throw new IntentError('too_many_pending', `At most ${limit} open ${what} per session`, { open, limit });
	}
}

/**
 * @method unique
 * @param {Array<String>} values
 * @returns {Array<String>} The values without repeats, in their first order
 * @private
 */
function unique(values) {
	return [...new Set(values)];
}

module.exports = { isShortString, checkWriter, parseReadSet, checkReadSet, checkLeases, checkPending };
