/**
 * The open agent sessions of each doc (contract §1.2 step 6): at most
 * `sessionsPerDoc` per doc, and one per Docassist request. Observe sessions
 * (§1.12) have slots of their own: one per agent user per doc, apart from
 * that limit.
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
		this.observers = new Map();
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
	 * @param {Boolean} [session.ownerOnly] Whether only `actedFor` may decide its suggestions (a proactive request, D-039)
	 * @returns {{id: String, documentName: String, requestId: String, userId: String, actedFor: String,
	 *   ownerOnly: Boolean}|null}
	 *   The session record, or null when refused
	 * @public
	 */
	reserve({ documentName, requestId, userId, actedFor, ownerOnly = false }) {
		const sessions = this.docs.get(documentName) ?? new Map();
		if (sessions.size >= this.sessionsPerDoc || [...sessions.values()].some((session) => session.requestId === requestId)) {
			return null;
		}
		const record = Object.freeze({ id: randomUUID(), documentName, requestId, userId, actedFor, ownerOnly });
		sessions.set(record.id, record);
		this.docs.set(documentName, sessions);
		return record;
	}

	/**
	 * This function takes an observe session slot on a doc (§1.12), unless the
	 * agent user already observes it. It does not count toward `sessionsPerDoc`.
	 *
	 * @method reserveObserver
	 * @param {Object} session
	 * @param {String} session.documentName
	 * @param {String} session.userId The agent user
	 * @returns {{id: String, documentName: String, requestId: null, userId: String, actedFor: null, observe: true}|null}
	 *   The session record, or null when refused
	 * @public
	 */
	reserveObserver({ documentName, userId }) {
		const sessions = this.observers.get(documentName) ?? new Map();
		if ([...sessions.values()].some((session) => session.userId === userId)) {
			return null;
		}
		const record = Object.freeze({ id: randomUUID(), documentName, requestId: null, userId, actedFor: null, observe: true });
		sessions.set(record.id, record);
		this.observers.set(documentName, sessions);
		return record;
	}

	/**
	 * This function frees a session's slot. Releasing twice does nothing.
	 *
	 * @method release
	 * @param {Object} record From reserve() or reserveObserver()
	 * @public
	 */
	release(record) {
		const slots = record.observe === true ? this.observers : this.docs;
		const sessions = slots.get(record.documentName);
		if (!sessions) {
			return;
		}
		sessions.delete(record.id);
		if (sessions.size === 0) {
			slots.delete(record.documentName);
		}
	}

	/**
	 * @method sessionsOf
	 * @param {String} documentName
	 * @returns {Array<Object>} The open session records of the doc, observe sessions apart
	 * @public
	 */
	sessionsOf(documentName) {
		return [...(this.docs.get(documentName)?.values() ?? [])];
	}
}

module.exports = { SessionRegistry };
