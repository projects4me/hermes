/**
 * Writes an API client's content into a doc (ADR D-041, Gaia Docs D-017).
 * The write is the caller's own edit: access is checked like a person's
 * connection, the change goes into the live Y.Doc (loading the doc when
 * nobody has it open), and it is saved, rendered, with the caller's token
 * only; a write Gaia does not take is taken back.
 */
const crypto = require('crypto');
const Y = require('yjs');
const { EDITOR_FIELD } = require('deltos');
const { AccessDenied, DENIAL_REASONS } = require('../authenticator');
const { documentNameOf } = require('../access');
const { replaceFragment } = require('../fragment-restore');
const { readEditorDoc } = require('../intents/agent-write');
const { toEditorDoc } = require('./content-convert');
const { targetDoc } = require('./target-doc');
const { WriteRefused } = require('./write-refused');

const TOKEN_REASONS = new Set([DENIAL_REASONS.noToken, DENIAL_REASONS.tokenRejected]);
const CHECKPOINT_ATTEMPTS = 3;

/**
 * This function turns a failed Gaia call into the write's refusal: Gaia
 * refusing the caller's token is told apart from Gaia failing.
 *
 * @method gaiaRefusal
 * @param {Error} error
 * @param {String} code The refusal for any other failure
 * @returns {WriteRefused}
 * @private
 */
function gaiaRefusal(error, code) {
	if (error.status === 401) {
		return new WriteRefused('unauthorized');
	}
	if (error.status === 403) {
		return new WriteRefused('forbidden', 'Gaia refused the write with the caller\'s token');
	}
	if (error.status === 404) {
		return new WriteRefused('not_found');
	}
	return new WriteRefused(code);
}

/**
 * This function turns a refused access check into the write's refusal.
 *
 * @method accessRefusal
 * @param {AccessDenied} error
 * @returns {WriteRefused}
 * @private
 */
function accessRefusal(error) {
	if (TOKEN_REASONS.has(error.reason)) {
		return new WriteRefused('unauthorized');
	}
	if (error.reason === DENIAL_REASONS.docNotReadable) {
		return new WriteRefused('not_found');
	}
	return new WriteRefused('forbidden', error.reason);
}

/**
 * The Yjs transaction origin of one write. It looks like a person's
 * connection to the change feed, block authors and the owner-only guard
 * (`context.userId`), and collects the suggestions the guard refused.
 *
 * @method writeOrigin
 * @param {String} userId
 * @returns {Object}
 * @private
 */
function writeOrigin(userId) {
	const refused = [];
	return {
		socketId: `content-write:${crypto.randomUUID()}`,
		context: { userId },
		refused,
		sendStateless(message) {
			const parsed = JSON.parse(message);
			if (parsed.type === 'suggestion.refused') {
				refused.push(parsed.id);
			}
		}
	};
}

/**
 * @class ContentWriter
 * @public
 */
class ContentWriter {
	/**
	 * @param {Object} options
	 * @param {Function} options.authenticate createAuthenticator()
	 * @param {Function} options.openDocument `(documentName, context) => Promise<DirectConnection>`, loading the doc if needed
	 * @param {Function} options.isRefused `(documentName) => Boolean` The doc was written by a newer schema
	 * @param {Function} options.isLocked `(documentName) => Boolean` Gaia last said the loaded doc is locked
	 * @param {Object} options.writers ContentStore: `saveChange`
	 * @param {Object} options.versions VersionStore: `checkpoint`, `hasChanged`
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ authenticate, openDocument, isRefused, isLocked, writers, versions, logger = console }) {
		this.authenticate = authenticate;
		this.openDocument = openDocument;
		this.isRefused = isRefused;
		this.isLocked = isLocked;
		this.writers = writers;
		this.versions = versions;
		this.logger = logger;
	}

	/**
	 * This function writes the content into the doc and saves it.
	 *
	 * @method write
	 * @param {Object} request
	 * @param {String} request.docId
	 * @param {String} request.token The caller's Gaia token
	 * @param {String} request.format `markdown` or `html`
	 * @param {String} request.content
	 * @param {String} request.mode `replace` or `append`
	 * @returns {Promise<{checkpointVersionId: String|null}>} The version taken before a replace
	 * @throws {WriteRefused}
	 * @public
	 */
	async write({ docId, token, format, content, mode }) {
		const documentName = documentNameOf(docId);
		const access = await this.checkAccess(token, documentName);
		// Converted before the doc is opened, so content that does not fit changes nothing.
		const written = toEditorDoc(format, content);

		let connection;
		try {
			// canWrite false: the load must not keep the caller's token as a writer; the write's own save carries a migration.
			connection = await this.openDocument(documentName, { ...access, token, canWrite: false });
		} catch (error) {
			this.logger.error(`collab: ${documentName} not loaded for a content write (${error.message})`);
			throw gaiaRefusal(error, 'gaia_unavailable');
		}
		try {
			return await this.apply(documentName, connection.document, { token, userId: access.userId, written, mode });
		} finally {
			await connection.disconnect().catch((error) => {
				this.logger.error(`collab: ${documentName} content write not closed (${error.message})`);
			});
		}
	}

	/**
	 * @method checkAccess
	 * @param {String} token
	 * @param {String} documentName
	 * @returns {Promise<Object>} The access, as createAuthenticator() gives it
	 * @throws {WriteRefused}
	 * @private
	 */
	async checkAccess(token, documentName) {
		let access;
		try {
			access = await this.authenticate({ token, documentName });
		} catch (error) {
			if (error instanceof AccessDenied) {
				throw accessRefusal(error);
			}
			this.logger.error(`collab: ${documentName} access for a content write not checked (${error.message})`);
			throw new WriteRefused('gaia_unavailable');
		}
		if (!access.mayWriteContent) {
			throw new WriteRefused('forbidden', 'doccontent.update denied');
		}
		if (access.locked) {
			throw new WriteRefused('doc_locked');
		}
		return access;
	}

	/**
	 * This function applies the write to the open doc and saves it with the
	 * caller's token only, in the doc's save queue (ContentStore.saveChange):
	 * a save Gaia refuses takes the write back, so it never reaches Gaia
	 * with another writer's token.
	 *
	 * @method apply
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @param {Object} write `{token, userId, written, mode}`
	 * @returns {Promise<{checkpointVersionId: String|null}>}
	 * @throws {WriteRefused}
	 * @private
	 */
	async apply(documentName, document, { token, userId, written, mode }) {
		if (this.isRefused(documentName)) {
			throw new WriteRefused('schema_version');
		}
		const checkpointVersionId = mode === 'replace' ? await this.checkpoint(documentName, document, token) : null;
		const origin = writeOrigin(userId);
		// Undoes this write's own items only, so edits made since are kept.
		const undo = new Y.UndoManager(document.getXmlFragment(EDITOR_FIELD), { trackedOrigins: new Set([origin]), captureTimeout: 0 });
		const change = () => {
			// The lock may have changed while Gaia answered.
			if (this.isLocked(documentName)) {
				throw new WriteRefused('doc_locked');
			}
			// A replace overwrites what is in the doc: all of it must be in the checkpoint.
			if (mode === 'replace' && this.versions.hasChanged(documentName, document)) {
				throw new WriteRefused('conflict', 'the doc changed while its checkpoint was taken; send the write again');
			}
			replaceFragment(document, targetDoc(this.editorContent(document), written, mode), origin);
			if (origin.refused.length > 0) {
				throw new WriteRefused('suggestion_refused', `the write removes suggestions only their person may decide: ${origin.refused.join(', ')}`);
			}
		};
		try {
			await this.writers.saveChange(documentName, document, { token, change, revert: () => undo.undo() });
		} catch (error) {
			if (error instanceof WriteRefused) {
				throw error;
			}
			this.logger.error(`collab: ${documentName} content write not saved (${error.message})`);
			throw gaiaRefusal(error, 'not_saved');
		} finally {
			undo.destroy();
		}
		return { checkpointVersionId };
	}

	/**
	 * @method editorContent
	 * @param {Y.Doc} document
	 * @returns {Node} The doc's editor content
	 * @throws {WriteRefused} `invalid_content` when the stored content does not fit the schema
	 * @private
	 */
	editorContent(document) {
		try {
			return readEditorDoc(document);
		} catch (error) {
			throw new WriteRefused('invalid_content', 'the doc\'s own content does not fit the schema');
		}
	}

	/**
	 * This function takes the version a replace can be undone to (D-006),
	 * with the caller's token. Edits made while Gaia answers get the version
	 * taken again, up to CHECKPOINT_ATTEMPTS times.
	 *
	 * @method checkpoint
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @param {String} token
	 * @returns {Promise<String|null>}
	 * @throws {WriteRefused} `checkpoint_failed`, or `unauthorized`/`forbidden` when Gaia refuses the token
	 * @private
	 */
	async checkpoint(documentName, document, token) {
		let versionId = null;
		try {
			for (let attempt = 0; attempt < CHECKPOINT_ATTEMPTS; attempt += 1) {
				versionId = await this.versions.checkpoint(documentName, document, null, token);
				if (!this.versions.hasChanged(documentName, document)) {
					break;
				}
			}
		} catch (error) {
			// Without it the replace could not be undone, so nothing is written.
			this.logger.error(`collab: ${documentName} checkpoint before a content write not saved (${error.message})`);
			throw gaiaRefusal(error, 'checkpoint_failed');
		}
		return versionId;
	}
}

module.exports = { ContentWriter };
