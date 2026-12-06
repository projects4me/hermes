/**
 * Handler of `decision.reason` (contract §2.3 "Rejection reason"): a person
 * says why they rejected a suggestion. Checks the message and hands it on;
 * anything invalid is ignored with no reply, and the reason text is never
 * logged. It never changes the doc.
 */

const MAX_REASON_LENGTH = 500;

/**
 * @method createDecisionReasonHandler
 * @param {Object} options
 * @param {Object} options.decisions DecisionReporter
 * @param {Object} [options.logger] console-like logger
 * @returns {Function}
 * @public
 */
function createDecisionReasonHandler({ decisions, logger = console }) {
	return ({ documentName, connection, message }) => {
		const suggestionId = typeof message.suggestionId === 'string' ? message.suggestionId : '';
		const reason = typeof message.reason === 'string' ? message.reason.trim() : '';
		const length = Array.from(reason).length;
		if (suggestionId === '' || length === 0 || length > MAX_REASON_LENGTH) {
			return undefined;
		}
		// Not awaited: Gaia may take its time, and the router runs a doc's stateless messages one at a time.
		Promise.resolve()
			.then(() => decisions.addReason({ documentName, connection, suggestionId, reason }))
			.catch((error) => logger.error(`collab: decision.reason on ${suggestionId} failed (${error.name})`));
		return undefined;
	};
}

module.exports = { createDecisionReasonHandler, MAX_REASON_LENGTH };
