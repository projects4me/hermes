/**
 * Who wrote what an agent session adds to a doc (contract §1.8): the
 * server-made ids of suggestions and notes, the attributes every suggestion
 * mark, proposed block and note carries, and the origin of the session's
 * Yjs transactions.
 */
const { newBlockId } = require('deltos');
const { AGENT_ORIGIN_PREFIX } = require('./feed-origin');

const SUGGESTION_ID_PREFIX = 's_';
const NOTE_ID_PREFIX = 'n_';
const MAX_ID_ATTEMPTS = 100;

/**
 * This function returns a new id with a prefix and 12 characters `[0-9a-z]`
 * that is not in `taken`, and adds it to `taken`.
 *
 * @method uniqueId
 * @param {String} prefix
 * @param {Set<String>} taken Ids in use
 * @returns {String}
 * @private
 */
function uniqueId(prefix, taken) {
	for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
		const id = `${prefix}${newBlockId()}`;
		if (!taken.has(id)) {
			taken.add(id);
			return id;
		}
	}
	throw new Error(`no unused ${prefix} id after ${MAX_ID_ATTEMPTS} attempts`);
}

/**
 * @method newSuggestionId
 * @param {Set<String>} taken Suggestion ids in the doc; the new id is added
 * @returns {String} `s_` + 12 characters
 * @public
 */
function newSuggestionId(taken) {
	return uniqueId(SUGGESTION_ID_PREFIX, taken);
}

/**
 * @method newNoteId
 * @param {Set<String>} taken Note ids in the doc; the new id is added
 * @returns {String} `n_` + 12 characters
 * @public
 */
function newNoteId(taken) {
	return uniqueId(NOTE_ID_PREFIX, taken);
}

/**
 * This function returns the attribution of something a session writes
 * (§1.8): every field is set by the server, except `reason`. A session of a
 * proactive request adds `ownerOnly: true` (§2.2, D-039); others leave it out.
 *
 * @method agentAttribution
 * @param {Object} options
 * @param {String} options.id Suggestion or note id
 * @param {{userId: String, actedFor: String, requestId: String, ownerOnly: Boolean}} options.session The session record
 * @param {String|null} [options.reason]
 * @param {Date} options.now
 * @returns {{id: String, source: String, authorId: String, actedFor: String, requestId: String, reason: String|null,
 *   createdAt: String, ownerOnly: (true|undefined)}}
 * @public
 */
function agentAttribution({ id, session, reason = null, now }) {
	const attribution = {
		id,
		source: 'agent',
		authorId: session.userId,
		actedFor: session.actedFor,
		requestId: session.requestId,
		reason,
		createdAt: now.toISOString()
	};
	return session.ownerOnly === true ? { ...attribution, ownerOnly: true } : attribution;
}

/**
 * @method agentOrigin
 * @param {String} sessionId
 * @returns {String} The origin of the session's Yjs transactions, `agent:<sessionId>`
 * @public
 */
function agentOrigin(sessionId) {
	return `${AGENT_ORIGIN_PREFIX}${sessionId}`;
}

module.exports = { SUGGESTION_ID_PREFIX, NOTE_ID_PREFIX, newSuggestionId, newNoteId, agentAttribution, agentOrigin };
