/**
 * Access rules of the collab server: who may open a doc and who may change
 * it, decided from Gaia's answers only.
 */

const DOCUMENT_NAME = /^doc:([A-Za-z0-9-]{1,64})$/;
const TRUE_VALUES = new Set([true, 1, '1', 't', 'true']);

/**
 * This function reads the doc id from a Hocuspocus document name `doc:<docId>`.
 *
 * @method parseDocumentName
 * @param {String} documentName
 * @returns {String|null} The doc id, or null for any other name
 * @public
 */
function parseDocumentName(documentName) {
	const match = typeof documentName === 'string' ? DOCUMENT_NAME.exec(documentName) : null;
	return match ? match[1] : null;
}

/**
 * This function returns the id of the user in a `GET /api/v1/user/me` body.
 *
 * @method userIdOf
 * @param {Object} me JSON:API body of `GET /api/v1/user/me`
 * @returns {String|null} The user id, or null when the body names no user
 * @public
 */
function userIdOf(me) {
	const id = me?.data?.id;
	return id === undefined || id === null ? null : String(id);
}

/**
 * This function decides whether the user may open the doc. A `doc.get` row
 * that denies refuses the connection; no row allows it.
 *
 * @method canOpen
 * @param {{allows: Function}} permissions From permissionsOf() (permissions.js)
 * @returns {Boolean}
 * @public
 */
function canOpen(permissions) {
	return permissions.allows('doc.get');
}

/**
 * This function decides whether the user may change the doc: `doc.update`
 * must be allowed and the doc must not be locked. Otherwise the connection
 * is read-only.
 *
 * @method canWrite
 * @param {{allows: Function}} permissions From permissionsOf() (permissions.js)
 * @param {Object} doc JSON:API body of `GET /api/v1/doc/{id}`
 * @returns {Boolean}
 * @public
 */
function canWrite(permissions, doc) {
	return mayUpdate(permissions) && !isLocked(doc);
}

/**
 * This function decides whether `doc.update` is allowed, ignoring the doc's
 * lock, so a refusal can tell forbidden from doc_locked.
 *
 * @method mayUpdate
 * @param {{allows: Function}} permissions From permissionsOf() (permissions.js)
 * @returns {Boolean}
 * @public
 */
function mayUpdate(permissions) {
	return permissions.allows('doc.update');
}

/**
 * This function decides whether `doccontent.update` is allowed: an API
 * client's content write needs it (ADR D-041).
 *
 * @method mayWriteContent
 * @param {{allows: Function}} permissions From permissionsOf() (permissions.js)
 * @returns {Boolean}
 * @public
 */
function mayWriteContent(permissions) {
	return permissions.allows('doccontent.update');
}

/**
 * This function tells whether the doc is locked.
 *
 * @method isLocked
 * @param {Object} doc JSON:API body of `GET /api/v1/doc/{id}`
 * @returns {Boolean}
 * @public
 */
function isLocked(doc) {
	return TRUE_VALUES.has(doc?.data?.attributes?.locked);
}

/**
 * This function returns the Hocuspocus document name of a doc.
 *
 * @method documentNameOf
 * @param {String} docId
 * @returns {String} `doc:<docId>`
 * @public
 */
function documentNameOf(docId) {
	return `doc:${docId}`;
}

module.exports = { parseDocumentName, documentNameOf, userIdOf, canOpen, canWrite, mayUpdate, mayWriteContent, isLocked };
