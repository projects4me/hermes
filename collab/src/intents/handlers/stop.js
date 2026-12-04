/**
 * The `stop` message (contract §1.5): the agent ends its work on the doc.
 * The session answers `ok`, then sends `stopped` and closes with 1000.
 */
const { IntentError, STOP_REASONS } = require('../intent-messages');

/**
 * This function returns the handler of `stop`.
 *
 * @method createStopHandler
 * @returns {Function} function({message, control}) → ok fields
 * @public
 */
function createStopHandler() {
	return function stop({ message, control }) {
		if (!STOP_REASONS.includes(message.reason)) {
			throw new IntentError('bad_message', `stop.reason must be one of ${STOP_REASONS.join(', ')}`);
		}
		control.endAfterReply(message.reason);
		return {};
	};
}

module.exports = { createStopHandler };
