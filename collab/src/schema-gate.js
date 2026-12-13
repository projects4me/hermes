/**
 * Decides, when a doc is loaded, what its stored schema version means for
 * the collab server (contract §2.4): a lower version is migrated with
 * Deltos' migrations, a higher one is refused, an equal one loads as is.
 */
const Y = require('yjs');
const { migrate, SCHEMA_VERSION } = require('deltos');

/**
 * @class SchemaGate
 * @public
 */
class SchemaGate {
	/**
	 * @param {Object} [options]
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ logger = console } = {}) {
		this.logger = logger;
		this.refused = new Set();
		this.unsaved = new Set();
	}

	/**
	 * This function brings a stored state into a loading document. The state
	 * is decoded and migrated apart from the document, so a state written by
	 * a newer schema never reaches it, and a migrated state reaches it in one
	 * update before any client syncs.
	 * A doc with nothing stored yet loads empty and is not migrated: its
	 * first save carries no version, and the next load migrates it.
	 *
	 * @method load
	 * @param {String} documentName
	 * @param {Y.Doc} document The document Hocuspocus is loading
	 * @param {Uint8Array|null} state The stored state, null when none is stored
	 * @returns {String} `current`, `migrated` (to be saved) or `too_new` (refused, nothing applied)
	 * @throws {Error} When the stored schema version is invalid
	 * @public
	 */
	load(documentName, document, state) {
		this.forget(documentName);
		if (!state) {
			return 'current';
		}
		const stored = new Y.Doc();
		try {
			Y.applyUpdate(stored, state);
			const { status, from, to } = migrate(stored);
			if (status === 'too_new') {
				this.refused.add(documentName);
				this.logger.error(`collab: ${documentName} refused, schema version ${from} is newer than ${SCHEMA_VERSION}`);
				return status;
			}
			Y.applyUpdate(document, Y.encodeStateAsUpdate(stored));
			if (status === 'migrated') {
				this.unsaved.add(documentName);
				this.logger.info(`collab: ${documentName} schema migrated from version ${from} to ${to}`);
			}
			return status;
		} catch (error) {
			this.logger.error(`collab: ${documentName} not loaded (invalid stored state or schema version)`);
			throw error;
		} finally {
			stored.destroy();
		}
	}

	/**
	 * @method isRefused
	 * @param {String} documentName
	 * @returns {Boolean} Whether the loaded doc was written by a newer schema
	 * @public
	 */
	isRefused(documentName) {
		return this.refused.has(documentName);
	}

	/**
	 * This function hands out a migration that is not saved yet, once: the
	 * caller saves it with a writer's token.
	 *
	 * @method takeUnsaved
	 * @param {String} documentName
	 * @returns {Boolean} Whether the doc's migration still had to be saved
	 * @public
	 */
	takeUnsaved(documentName) {
		return this.unsaved.delete(documentName);
	}

	/**
	 * This function hands a migration back after its save failed, so the next
	 * writer to join saves it.
	 *
	 * @method keepUnsaved
	 * @param {String} documentName
	 * @public
	 */
	keepUnsaved(documentName) {
		this.unsaved.add(documentName);
	}

	/**
	 * This function drops what the gate knows about an unloaded doc.
	 *
	 * @method forget
	 * @param {String} documentName
	 * @public
	 */
	forget(documentName) {
		this.refused.delete(documentName);
		this.unsaved.delete(documentName);
	}
}

module.exports = { SchemaGate };
