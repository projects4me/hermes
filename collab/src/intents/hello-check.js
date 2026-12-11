/**
 * The Gaia checks of an agent's `hello` (contract §1.2 steps 1 to 3, §1.12):
 * who the agent is, that it may read the doc, and either which Docassist
 * request (and so which user) it acts for or, for an observe session, that
 * the doc is in a proactive AI mode. Gaia decides; this module only reads its
 * answers.
 */
const { userIdOf, canOpen, isLocked } = require('../access');
const { permissionsOf } = require('../permissions');
const { IntentError } = require('./intent-messages');
const { aiModeOf, PROACTIVE_MODES } = require('./ai-mode');

const REFUSED_STATUSES = new Set([401, 403, 404]);
const CLOSED_ASSIST_STATUSES = new Set(['done', 'failed', 'cancelled']);

/** The Docassist kind of a run Clio started on its own (D-039): its suggestions are owner-only. */
const PROACTIVE_KIND = 'proactive';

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
 * This function runs §1.2 steps 1 and 2 with the agent's token:
 * 1. `GET /api/v1/user/me?include=aclPermissions`: a valid token whose `doc.get` is not denied;
 * 2. `GET /api/v1/doc/<docId>`: readable and not locked.
 *
 * @method checkReader
 * @param {Object} gaia Gaia client
 * @param {{token: String, docId: String}} hello
 * @returns {Promise<{userId: String, projectId: String, doc: Object}>}
 * @throws {IntentError} `unauthenticated`, `forbidden`, `doc_locked` or `internal`
 * @private
 */
async function checkReader(gaia, { token, docId }) {
	const me = await askGaia(() => gaia.getMe(token), 'unauthenticated', 'Token refused');
	const userId = userIdOf(me);
	if (userId === null) {
		throw new IntentError('unauthenticated', 'Token refused');
	}
	if (!canOpen(permissionsOf(me))) {
		throw new IntentError('forbidden', 'doc.get denied');
	}
	const doc = await askGaia(() => gaia.getDoc(token, docId), 'forbidden', 'Doc not readable');
	const projectId = doc?.data?.attributes?.projectId;
	if (projectId === undefined || projectId === null) {
		throw new IntentError('forbidden', 'Doc not readable');
	}
	if (isLocked(doc)) {
		throw new IntentError('doc_locked', 'Doc is locked');
	}
	return { userId, projectId: String(projectId), doc };
}

/**
 * This function returns the check run on an agent's `hello`, with the
 * agent's own token: §1.2 steps 1 and 2, then
 * 3. `GET /api/v1/docassist/<requestId>`: for this doc, naming this agent user, still open.
 *
 * @method createHelloCheck
 * @param {Object} options
 * @param {Object} options.gaia Gaia client (createGaiaClient)
 * @returns {Function} Async function(hello) → `{userId, docId, projectId, requestId, actedFor, ownerOnly}`;
 *   `ownerOnly` is true for a proactive request (D-039)
 * @public
 */
function createHelloCheck({ gaia }) {
	/**
	 * @method checkHello
	 * @param {Object} hello From parseHello
	 * @returns {Promise<{userId: String, docId: String, projectId: String, requestId: String, actedFor: String,
	 *   ownerOnly: Boolean}>}
	 * @throws {IntentError} `unauthenticated`, `forbidden`, `doc_locked`, `request_mismatch` or `internal`
	 * @private
	 */
	return async function checkHello({ token, docId, requestId }) {
		const { userId, projectId } = await checkReader(gaia, { token, docId });
		const assist = await askGaia(() => gaia.getAssist(token, requestId), 'request_mismatch', 'Request not found');
		if (!matches(assist, { docId, userId })) {
			throw new IntentError('request_mismatch', 'Request is not an open request of this agent on this doc');
		}
		return { userId, docId, projectId, requestId, actedFor: assist.requestedBy, ownerOnly: assist.kind === PROACTIVE_KIND };
	};
}

/**
 * This function returns the check run on an observe `hello` (§1.12), with the
 * agent's own token: §1.2 steps 1 and 2, then the doc's `aiMode` (from the
 * same read) must be `mine` or `everywhere`.
 *
 * @method createObserveCheck
 * @param {Object} options
 * @param {Object} options.gaia Gaia client (createGaiaClient)
 * @returns {Function} Async function(hello) → `{userId, docId, projectId, aiMode}`
 * @public
 */
function createObserveCheck({ gaia }) {
	/**
	 * @method checkObserve
	 * @param {Object} hello From parseHello
	 * @returns {Promise<{userId: String, docId: String, projectId: String, aiMode: String}>}
	 * @throws {IntentError} `unauthenticated`, `forbidden`, `doc_locked`, `ai_mode` or `internal`
	 * @private
	 */
	return async function checkObserve({ token, docId }) {
		const { userId, projectId, doc } = await checkReader(gaia, { token, docId });
		const aiMode = aiModeOf(doc);
		if (!PROACTIVE_MODES.has(aiMode)) {
			throw new IntentError('ai_mode', 'The doc is not in a proactive AI mode', { aiMode });
		}
		return { userId, docId, projectId, aiMode };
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

module.exports = { createHelloCheck, createObserveCheck };
