/**
 * Records each decision on an agent's suggestion in Gaia (contract §2.3
 * "Recording", Gaia `Docassistdecision`): one row per request and suggestion,
 * created with the token of the person who decided (Gaia Docs D-003), or with
 * a writer's token for `expired` and a restore. A duplicate (422) is ignored;
 * any other failure is logged with ids and status only (never the reason
 * text) and not retried. Nothing here throws: recording never affects the doc.
 */

/**
 * @class DecisionRecorder
 * @public
 */
class DecisionRecorder {
	/**
	 * @param {Object} options
	 * @param {Object} options.gaia Gaia client (createDecision, addDecisionReason)
	 * @param {Object} options.targets function versionTarget(documentName) → `{docId, projectId, writers}`|null
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ gaia, targets, logger = console }) {
		Object.assign(this, { gaia, targets, logger });
	}

	/**
	 * This function records one decision.
	 *
	 * @method record
	 * @param {Object} decision
	 * @param {String} decision.documentName
	 * @param {String} decision.requestId The Docassist id
	 * @param {String} decision.suggestionId
	 * @param {String} decision.outcome `accepted`, `edited`, `rejected` or `expired`
	 * @param {String|null} decision.token The deciding person's token; null to use a writer's
	 * @param {Boolean} [decision.byPerson] A person decided: never fall back to a writer's token
	 * @returns {Promise<String|null>} Id of the recorded row, null when it was not recorded
	 * @public
	 */
	async record({ documentName, requestId, suggestionId, outcome, token, byPerson = false }) {
		const label = `decision ${outcome} on ${requestId}/${suggestionId}`;
		if (byPerson && token === null) {
			this.logger.error(`collab: ${label} not recorded (no token for the person)`);
			return null;
		}
		const target = this.targets.versionTarget(documentName);
		if (target === null) {
			this.logger.error(`collab: ${label} not recorded (doc not loaded)`);
			return null;
		}
		const attributes = { docassistId: requestId, docId: target.docId, projectId: target.projectId, suggestionId, outcome };
		const create = (withToken) => this.gaia.createDecision(withToken, attributes);
		try {
			if (token !== null) {
				return await create(token);
			}
			const { accepted, value } = await target.writers.firstAccepted(create);
			if (!accepted) {
				this.logger.error(`collab: ${label} not recorded (no writer token)`);
				return null;
			}
			return value;
		} catch (error) {
			if (error.status === 422) {
				this.logger.info(`collab: ${label} not recorded (422, likely already recorded)`);
			} else {
				this.logger.error(`collab: ${label} not recorded (${error.status ?? error.name})`);
			}
			return null;
		}
	}

	/**
	 * This function adds a rejection reason to a recorded decision, with the deciding person's token.
	 *
	 * @method addReason
	 * @param {Object} options
	 * @param {Promise<String|null>} options.recorded What `record` returned for the decision
	 * @param {String} options.token
	 * @param {String} options.reason
	 * @param {String} options.requestId For the log
	 * @param {String} options.suggestionId For the log
	 * @returns {Promise<Boolean>} Whether Gaia took the reason
	 * @public
	 */
	async addReason({ recorded, token, reason, requestId, suggestionId }) {
		const decisionId = await recorded;
		const label = `rejection reason on ${requestId}/${suggestionId}`;
		if (decisionId === null) {
			this.logger.error(`collab: ${label} not recorded (decision not recorded)`);
			return false;
		}
		try {
			await this.gaia.addDecisionReason(token, decisionId, reason);
			return true;
		} catch (error) {
			this.logger.error(`collab: ${label} not recorded (${error.status ?? error.name})`);
			return false;
		}
	}
}

module.exports = { DecisionRecorder };
