/**
 * Opens an agent session on a doc (contract §1.2): the Gaia checks, the
 * versions, a connected writer, a session slot and the checkpoint version
 * taken before `ready` (§3.1).
 */
const { documentNameOf } = require('../access');
const { IntentError, checkVersions } = require('./intent-messages');

/**
 * @class SessionOpener
 * @public
 */
class SessionOpener {
	/**
	 * @param {Object} options
	 * @param {Function} options.checkHello From createHelloCheck
	 * @param {Object} options.registry SessionRegistry
	 * @param {Function} options.findDocument function(documentName) → the loaded Y.Doc, or undefined
	 * @param {Function} options.hasConnectedWriter function(documentName) → Boolean
	 * @param {Object} options.versions VersionStore, for `checkpoint`
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ checkHello, registry, findDocument, hasConnectedWriter, versions, logger = console }) {
		this.logger = logger;
		this.checkHello = checkHello;
		this.registry = registry;
		this.findDocument = findDocument;
		this.hasConnectedWriter = hasConnectedWriter;
		this.versions = versions;
	}

	/**
	 * This function runs the checks of §1.2 in order and takes the checkpoint.
	 * The caller releases the returned record when the session ends.
	 *
	 * @method open
	 * @param {Object} hello From parseHello
	 * @returns {Promise<{record: Object, document: Y.Doc, checkpointVersionId: String}>}
	 * @throws {IntentError} The refusal of the first check that fails
	 * @public
	 */
	async open(hello) {
		const identity = await this.checkHello(hello);
		checkVersions(hello);
		const documentName = documentNameOf(identity.docId);
		const document = this.findDocument(documentName);
		if (!document || !this.hasConnectedWriter(documentName)) {
			throw new IntentError('no_writer', 'No person with write access is connected to the doc');
		}
		const record = this.registry.reserve({
			documentName,
			requestId: identity.requestId,
			userId: identity.userId,
			actedFor: identity.actedFor
		});
		if (!record) {
			throw new IntentError('too_many_sessions', 'Too many agent sessions on this doc, or one for this request');
		}
		try {
			const checkpointVersionId = await this.takeCheckpoint(documentName, document, identity.requestId);
			if (this.findDocument(documentName) !== document || !this.hasConnectedWriter(documentName)) {
				// The last writer left during the checkpoint, or the doc unloaded (or was loaded again as a new
				// document): the session would have no writer, or no document, to work on.
				throw new IntentError('no_writer', 'No person with write access is connected to the doc');
			}
			return { record, document, checkpointVersionId };
		} catch (error) {
			// Every failure after `reserve` frees the slot.
			this.registry.release(record);
			throw error;
		}
	}

	/**
	 * This function takes the checkpoint version of §3.1.
	 *
	 * @method takeCheckpoint
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @param {String} requestId
	 * @returns {Promise<String>} The version id
	 * @throws {IntentError} checkpoint_failed
	 * @private
	 */
	async takeCheckpoint(documentName, document, requestId) {
		let versionId = null;
		try {
			versionId = await this.versions.checkpoint(documentName, document, requestId);
		} catch (error) {
			// The message holds the Gaia status only, never a token.
			this.logger.error(`collab: ${documentName} checkpoint not saved (${error.message})`);
		}
		if (!versionId) {
			throw new IntentError('checkpoint_failed', 'The checkpoint version could not be saved');
		}
		return versionId;
	}
}

module.exports = { SessionOpener };
