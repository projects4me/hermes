/**
 * The handler table of an observe session (contract §1.12): it keeps the
 * handlers that write nothing (`stop`) and answers every other message type
 * with `read_only`.
 */
const { IntentError } = require('../intent-messages');

/** Message types an observe session may send. */
const OBSERVE_TYPES = Object.freeze(['stop']);

/**
 * @method refuseWrite
 * @throws {IntentError} read_only
 * @private
 */
function refuseWrite() {
	throw new IntentError('read_only', 'An observe session writes nothing');
}

/**
 * This function returns the observe session's handler table from the
 * session's: the same message types, the writes refused.
 *
 * @method createReadOnlyHandlers
 * @param {Map<String, Function>} handlers Message type → handler, of a regular session
 * @returns {Map<String, Function>}
 * @public
 */
function createReadOnlyHandlers(handlers) {
	return new Map([...handlers.entries()].map(([type, handler]) => [type, OBSERVE_TYPES.includes(type) ? handler : refuseWrite]));
}

module.exports = { createReadOnlyHandlers };
