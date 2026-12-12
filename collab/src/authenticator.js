const { parseDocumentName, userIdOf, canOpen, canWrite, mayUpdate, mayWriteContent, isLocked } = require('./access');
const { permissionsOf } = require('./permissions');

const REFUSED_STATUSES = new Set([401, 403, 404]);

/** The stable reasons an AccessDenied carries; callers map on these, never on wording. */
const DENIAL_REASONS = Object.freeze({
	unknownDocument: 'unknown document name',
	noToken: 'no token',
	tokenRejected: 'token rejected',
	docGetDenied: 'doc.get denied',
	docNotReadable: 'doc not readable',
	noProject: 'doc has no project'
});

/**
 * Error for a refused connection. Its message names the reason, never the
 * token.
 *
 * @class AccessDenied
 * @public
 */
class AccessDenied extends Error {
	constructor(reason) {
		super(`access denied: ${reason}`);
		this.name = 'AccessDenied';
		this.reason = reason;
	}
}

/**
 * This function returns the check run when a client opens `doc:<docId>`
 * with its Gaia OAuth access token: `GET /api/v1/user/me` (`doc.get` must not be denied),
 * then `GET /api/v1/doc/<id>` with the same token.
 *
 * @method createAuthenticator
 * @param {Object} options
 * @param {Object} options.gaia Gaia client (createGaiaClient)
 * @returns {Function} Async function({token, documentName}) → `{userId, docId, projectId, canWrite, mayUpdate, mayWriteContent, locked}`
 * @public
 */
function createAuthenticator({ gaia }) {
	/**
	 * This function calls Gaia and turns its refusals into AccessDenied.
	 *
	 * @method askGaia
	 * @param {Function} call
	 * @param {String} reason
	 * @returns {Promise<Object>}
	 * @throws {AccessDenied} When Gaia answers 401, 403 or 404
	 * @private
	 */
	async function askGaia(call, reason) {
		try {
			return await call();
		} catch (error) {
			if (REFUSED_STATUSES.has(error.status)) {
				throw new AccessDenied(reason);
			}
			throw error;
		}
	}

	/**
	 * @method authenticate
	 * @param {Object} payload
	 * @param {String} payload.token Gaia OAuth access token sent by the client
	 * @param {String} payload.documentName Hocuspocus document name
	 * @returns {Promise<{userId: String, docId: String, projectId: String, canWrite: Boolean, mayUpdate: Boolean, mayWriteContent: Boolean, locked: Boolean}>}
	 * @throws {AccessDenied} When the user may not open the doc
	 * @throws {Error} When Gaia cannot be reached
	 * @private
	 */
	return async function authenticate({ token, documentName }) {
		const docId = parseDocumentName(documentName);
		if (!docId) {
			throw new AccessDenied(DENIAL_REASONS.unknownDocument);
		}
		if (typeof token !== 'string' || token === '') {
			throw new AccessDenied(DENIAL_REASONS.noToken);
		}
		const me = await askGaia(() => gaia.getMe(token), DENIAL_REASONS.tokenRejected);
		const userId = userIdOf(me);
		if (userId === null) {
			throw new AccessDenied(DENIAL_REASONS.tokenRejected);
		}
		const permissions = permissionsOf(me);
		if (!canOpen(permissions)) {
			throw new AccessDenied(DENIAL_REASONS.docGetDenied);
		}
		const doc = await askGaia(() => gaia.getDoc(token, docId), DENIAL_REASONS.docNotReadable);
		const projectId = doc?.data?.attributes?.projectId;
		if (projectId === undefined || projectId === null) {
			throw new AccessDenied(DENIAL_REASONS.noProject);
		}
		return {
			userId,
			docId,
			projectId: String(projectId),
			canWrite: canWrite(permissions, doc),
			mayUpdate: mayUpdate(permissions),
			mayWriteContent: mayWriteContent(permissions),
			locked: isLocked(doc)
		};
	};
}

module.exports = { createAuthenticator, AccessDenied, DENIAL_REASONS };
