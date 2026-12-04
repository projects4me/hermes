/**
 * The open agent sessions of each doc (contract §1.2 step 6): at most
 * `sessionsPerDoc` per doc, and one per Docassist request.
 */
const { randomUUID } = require('node:crypto');

/**
 * @class SessionRegistry
 * @public
 */
class SessionRegistry {
	/**
	 * @param {Object} options
	 * @param {Number} options.sessionsPerDoc COLLAB_AGENT_SESSIONS_PER_DOC
	 */
	constructor({ sessionsPerDoc }) {
		this.sessionsPerDoc = sessionsPerDoc;
		this.docs = new Map();
	}

	/**
	 * This function takes a session slot on a doc, unless the doc is full or
	 * the request already has a session.
	 *
	 * @method reserve
	 * @param {Object} session
	 * @param {String} session.documentName
	 * @param {String} session.requestId
	 * @param {String} session.userId The agent user
	 * @param {String} session.actedFor The user the agent acts for
	 * @returns {{id: String, documentName: String, requestId: String, userId: String, actedFor: String}|null}
	 *   The session record, or null when refused
	 * @public
	 */
	reserve({ documentName, requestId, userId, actedFor }) {
		const sessions = this.docs.get(documentName) ?? new Map();
		if (sessions.size >= this.sessionsPerDoc || [...sessions.values()].some((session) => session.requestId === requestId)) {
			return null;
		}
		const record = Object.freeze({ id: randomUUID(), documentName, requestId, userId, actedFor });
		sessions.set(record.id, record);
		this.docs.set(documentName, sessions);
		return record;
	}

	/**
	 * This function frees a session's slot. Releasing twice does nothing.
	 *
	 * @method release
	 * @param {Object} record From reserve()
	 * @public
	 */
	release(record) {
		const sessions = this.docs.get(record.documentName);
		if (!sessions) {
			return;
		}
		sessions.delete(record.id);
		if (sessions.size === 0) {
			this.docs.delete(record.documentName);
		}
	}

	/**
	 * @method sessionsOf
	 * @param {String} documentName
	 * @returns {Array<Object>} The open session records of the doc
	 * @public
	 */
	sessionsOf(documentName) {
		return [...(this.docs.get(documentName)?.values() ?? [])];
	}
}

module.exports = { SessionRegistry };
