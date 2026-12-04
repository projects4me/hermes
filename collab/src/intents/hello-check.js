/**
 * The Gaia checks of an agent's `hello` (contract §1.2 steps 1 to 3): who the
 * agent is, that it may read the doc, and which Docassist request (and so
 * which user) it acts for. Gaia decides; this module only reads its answers.
 */
const { allowedEntities, canOpen, isLocked } = require('../access');
const { IntentError } = require('./intent-messages');

const REFUSED_STATUSES = new Set([401, 403, 404]);
const CLOSED_ASSIST_STATUSES = new Set(['done', 'failed', 'cancelled']);

/**
 * This function returns the check run on an agent's `hello`, with the
 * agent's own token:
 * 1. `GET /api/v1/user/me?include=aclPermissions`: a valid token with `doc.get`;
 * 2. `GET /api/v1/doc/<docId>`: readable and not locked;
 * 3. `GET /api/v1/docassist/<requestId>`: for this doc, naming this agent user, still open.
 *
 * @method createHelloCheck
 * @param {Object} options
 * @param {Object} options.gaia Gaia client (createGaiaClient)
 * @returns {Function} Async function(hello) → `{userId, docId, projectId, requestId, actedFor}`
 * @public
 */
function createHelloCheck({ gaia }) {
	/**
	 * This function calls Gaia and turns its refusals into an IntentError.
	 *
	 * @method askGaia
	 * @param {Function} call
	 * @param {String} code Error code of a refusal
	 * @param {String} message
	 * @returns {Promise<Object>}
	 * @throws {IntentError} The given code when Gaia answers 401, 403 or 404; `internal` on any other failure
	 * @private
	 */
	async function askGaia(call, code, message) {
		try {
			return await call();
		} catch (error) {
			if (REFUSED_STATUSES.has(error.status)) {
				throw new IntentError(code, message);
			}
			throw new IntentError('internal', 'Gaia could not be reached');
		}
	}

	/**
	 * @method checkHello
	 * @param {Object} hello From parseHello
	 * @returns {Promise<{userId: String, docId: String, projectId: String, requestId: String, actedFor: String}>}
	 * @throws {IntentError} `unauthenticated`, `forbidden`, `doc_locked`, `request_mismatch` or `internal`
	 * @private
	 */
	return async function checkHello({ token, docId, requestId }) {
		const me = await askGaia(() => gaia.getMe(token), 'unauthenticated', 'Token refused');
		const userId = me?.data?.id;
		if (userId === undefined || userId === null) {
			throw new IntentError('unauthenticated', 'Token refused');
		}
		if (!canOpen(allowedEntities(me))) {
			throw new IntentError('forbidden', 'No doc.get permission');
		}
		const doc = await askGaia(() => gaia.getDoc(token, docId), 'forbidden', 'Doc not readable');
		const projectId = doc?.data?.attributes?.projectId;
		if (projectId === undefined || projectId === null) {
			throw new IntentError('forbidden', 'Doc not readable');
		}
		if (isLocked(doc)) {
			throw new IntentError('doc_locked', 'Doc is locked');
		}
		const assist = await askGaia(() => gaia.getAssist(token, requestId), 'request_mismatch', 'Request not found');
		if (!matches(assist, { docId, userId: String(userId) })) {
			throw new IntentError('request_mismatch', 'Request is not an open request of this agent on this doc');
		}
		return { userId: String(userId), docId, projectId: String(projectId), requestId, actedFor: assist.requestedBy };
	};
}

/**
 * This function tells whether a Docassist request is open, on the doc, for
 * this agent user, and names the user it acts for.
 *
 * @method matches
 * @param {Object|null} assist From gaia.getAssist
 * @param {{docId: String, userId: String}} expected
 * @returns {Boolean}
 * @private
 */
function matches(assist, { docId, userId }) {
	return assist !== null
		&& assist.docId === docId
		&& assist.agentUserId === userId
		&& assist.requestedBy !== null
		&& !assist.finished
		&& !CLOSED_ASSIST_STATUSES.has(assist.status);
}

module.exports = { createHelloCheck };
