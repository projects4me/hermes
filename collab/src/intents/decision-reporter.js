/**
 * Where a decision on an agent's suggestion goes once it is detected
 * (contract §1.7 `suggestion`, §2.3): the owning agent session, Gaia
 * (`Docassistdecision`) and, for a person's rejection, the window in which
 * that person may add a reason. A reason, when it comes, goes the same two
 * ways: a second `suggestion` frame and the recorded row.
 */
const { suggestionFrame } = require('./intent-messages');

/**
 * @class DecisionReporter
 * @public
 */
class DecisionReporter {
	/**
	 * @param {Object} options
	 * @param {Object} options.recorder DecisionRecorder
	 * @param {Object} options.rejections RecentRejections
	 */
	constructor({ recorder, rejections }) {
		Object.assign(this, { recorder, rejections });
	}

	/**
	 * This function reports one decision.
	 *
	 * @method report
	 * @param {Object} options
	 * @param {{documentName: String, requestId: String}} options.record The owning session
	 * @param {Function} options.send function(frame) sends a frame to the session (a no-op once it closed)
	 * @param {Object} options.decision `id`, `state`, `by`, `token` (null: a writer's), `connection` (null: not a person's)
	 * @returns {Promise<String|null>} What the recorder returned
	 * @public
	 */
	report({ record, send, decision }) {
		const { id, state, by, token, connection } = decision;
		send(suggestionFrame({ id, state, by }));
		const recorded = this.recorder.record({
			documentName: record.documentName,
			requestId: record.requestId,
			suggestionId: id,
			outcome: state,
			token,
			byPerson: connection !== null
		});
		if (state === 'rejected' && connection !== null && token !== null) {
			this.rejections.remember({
				documentName: record.documentName,
				suggestionId: id,
				connection,
				details: { requestId: record.requestId, by, token, send, recorded }
			});
		}
		return recorded;
	}

	/**
	 * This function adds a person's reason to their recent rejection; anything else is ignored.
	 *
	 * @method addReason
	 * @param {Object} options
	 * @param {String} options.documentName
	 * @param {Object} options.connection The connection the reason came on
	 * @param {String} options.suggestionId
	 * @param {String} options.reason Already trimmed and checked
	 * @returns {Promise<Boolean>} Whether the reason was taken and recorded
	 * @public
	 */
	async addReason({ documentName, connection, suggestionId, reason }) {
		const rejection = this.rejections.take({ documentName, suggestionId, connection });
		if (rejection === null) {
			return false;
		}
		const { requestId, by, token, send, recorded } = rejection;
		send(suggestionFrame({ id: suggestionId, state: 'rejected', by, reason }));
		return this.recorder.addReason({ recorded, token, reason, requestId, suggestionId });
	}
}

/**
 * A reporter that only tells the agent session, for a server without Gaia recording (tests).
 *
 * @property SEND_ONLY
 * @type {{report: Function}}
 * @public
 */
const SEND_ONLY = Object.freeze({
	report: ({ send, decision }) => send(suggestionFrame({ id: decision.id, state: decision.state, by: decision.by }))
});

module.exports = { DecisionReporter, SEND_ONLY };
