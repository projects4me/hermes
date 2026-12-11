/**
 * Opens an agent session on a doc (contract §1.2): the Gaia checks, the
 * versions, a connected writer, a session slot and the checkpoint version
 * taken before `ready` (§3.1). An observe session (§1.12) needs only the Gaia
 * checks of its own, the versions, the doc loaded and an observe slot.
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
	 * @param {Function} [options.checkObserve] From createObserveCheck; without it an observe hello is refused
	 *   (`bad_message`)
	 * @param {Object} options.registry SessionRegistry
	 * @param {Function} options.findDocument function(documentName) → the loaded Y.Doc, or undefined
	 * @param {Function} options.hasConnectedWriter function(documentName) → Boolean
	 * @param {Object} options.versions VersionStore, for `checkpoint`
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ checkHello, checkObserve = null, registry, findDocument, hasConnectedWriter, versions, logger = console }) {
		this.logger = logger;
		this.checkHello = checkHello;
		this.checkObserve = checkObserve;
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
		if (hello.observe) {
			return this.openObserver(hello);
		}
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
			actedFor: identity.actedFor,
			ownerOnly: identity.ownerOnly === true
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
	 * This function opens an observe session (§1.12): no request, no writer
	 * needed and no checkpoint, so `checkpointVersionId` is null. The doc must
	 * be loaded: a person has it open.
	 *
	 * @method openObserver
	 * @param {Object} hello From parseHello, with `observe`
	 * @returns {Promise<{record: Object, document: Y.Doc, checkpointVersionId: null}>}
	 * @throws {IntentError} The refusal of the first check that fails
	 * @private
	 */
	async openObserver(hello) {
		if (this.checkObserve === null) {
			throw new IntentError('bad_message', 'Observe sessions are not served');
		}
		const identity = await this.checkObserve(hello);
		checkVersions(hello);
		const documentName = documentNameOf(identity.docId);
		const document = this.findDocument(documentName);
		if (!document) {
			throw new IntentError('no_writer', 'No person has the doc open');
		}
		const record = this.registry.reserveObserver({ documentName, userId: identity.userId });
		if (!record) {
			throw new IntentError('too_many_sessions', 'This agent already observes the doc');
		}
		return { record, document, checkpointVersionId: null };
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
