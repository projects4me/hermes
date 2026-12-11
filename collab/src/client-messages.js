/**
 * The messages the collab server sends to clients outside the Yjs sync:
 * stateless JSON messages and the close codes it uses. This is the contract
 * with Prometheus, documented in collab/README.md.
 */
const { SCHEMA_VERSION } = require('deltos');

/** Close code for a connection the server ends for good: the client must not reconnect on its own. */
const UNAUTHORIZED_CODE = 4401;

/** Close events, frozen so no caller changes the contract by accident. */
const CLOSE_EVENTS = Object.freeze({
	docDeleted: Object.freeze({ code: UNAUTHORIZED_CODE, reason: 'doc deleted' }),
	accessLost: Object.freeze({ code: UNAUTHORIZED_CODE, reason: 'access lost' }),
	updateTooLarge: Object.freeze({ code: 1009, reason: 'update too large' }),
	tooManyUpdates: Object.freeze({ code: 4429, reason: 'too many updates' }),
	schemaTooNew: Object.freeze({ code: 4409, reason: 'schema too new' })
});

/**
 * This function returns the message telling a client whether it may edit.
 *
 * @method accessMessage
 * @param {Boolean} readOnly
 * @param {String} reason Why Gaia asked for the re-check: locked, unlocked, deleted or access
 * @returns {String} JSON
 * @public
 */
function accessMessage(readOnly, reason) {
	return JSON.stringify({ type: 'access', readOnly, reason });
}

/**
 * @method deletedMessage
 * @returns {String} JSON
 * @public
 */
function deletedMessage() {
	return JSON.stringify({ type: 'deleted' });
}

/**
 * This function returns the message telling clients that Gaia has not taken
 * the doc's changes since the given time.
 *
 * @method unsavedMessage
 * @param {Date} since First failed save
 * @returns {String} JSON
 * @public
 */
function unsavedMessage(since) {
	return JSON.stringify({ type: 'unsaved', since: since.toISOString() });
}

/**
 * @method savedMessage
 * @returns {String} JSON
 * @public
 */
function savedMessage() {
	return JSON.stringify({ type: 'saved' });
}

/**
 * This function returns the message telling a client the editor schema
 * version of the doc it opened.
 *
 * @method schemaMessage
 * @returns {String} JSON
 * @public
 */
function schemaMessage() {
	return JSON.stringify({ type: 'schema', version: SCHEMA_VERSION });
}

/**
 * @method versionNamedMessage
 * @param {String} versionId The Docversion id
 * @returns {String} JSON
 * @public
 */
function versionNamedMessage(versionId) {
	return JSON.stringify({ type: 'version.named', versionId: String(versionId) });
}

/**
 * @method versionFailedMessage
 * @param {String} code `invalid`, `forbidden`, `doc_locked` or `failed`
 * @returns {String} JSON
 * @public
 */
function versionFailedMessage(code) {
	return JSON.stringify({ type: 'version.failed', code });
}

/**
 * This function returns the requester's answer to a `restore` that was
 * applied. `versionId` is the restore version, null when it could not be
 * saved yet (it is retried in the background).
 *
 * @method restoreDoneMessage
 * @param {String|null} ref The requester's ref
 * @param {String|null} versionId
 * @returns {String} JSON
 * @public
 */
function restoreDoneMessage(ref, versionId) {
	return JSON.stringify({ type: 'restore.result', ref, ok: true, versionId: versionId === null ? null : String(versionId) });
}

/**
 * @method restoreFailedMessage
 * @param {String|null} ref The requester's ref
 * @param {String} code `forbidden`, `doc_locked`, `not_found`, `schema_version` or `failed`
 * @returns {String} JSON
 * @public
 */
function restoreFailedMessage(ref, code) {
	return JSON.stringify({ type: 'restore.result', ref, ok: false, code });
}

/**
 * This function returns the message telling every client of the doc that
 * it was restored.
 *
 * @method restoredMessage
 * @param {String} versionId The version that was restored
 * @param {String} by The requester's user id; null when the connection has none
 * @returns {String} JSON
 * @public
 */
function restoredMessage(versionId, by) {
	return JSON.stringify({ type: 'restored', versionId: String(versionId), by: by == null ? null : String(by) });
}

/**
 * This function returns the message telling a person that the server undid
 * their decision on an owner-only suggestion made for someone else (§2.3).
 *
 * @method suggestionRefusedMessage
 * @param {String} id The suggestion id
 * @returns {String} JSON
 * @public
 */
function suggestionRefusedMessage(id) {
	return JSON.stringify({ type: 'suggestion.refused', id: String(id) });
}

module.exports = {
	CLOSE_EVENTS, accessMessage, deletedMessage, unsavedMessage, savedMessage, schemaMessage,
	versionNamedMessage, versionFailedMessage, restoreDoneMessage, restoreFailedMessage, restoredMessage,
	suggestionRefusedMessage
};
