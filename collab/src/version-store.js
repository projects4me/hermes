/**
 * Versions of a doc (D-028, contract §3.1): takes a full snapshot of the
 * Y.Doc and saves it to Gaia as a Docversionstate, then the Docversion that
 * lists it. Keeps per-doc bookkeeping in memory only while the doc is loaded.
 *
 * "Changed" means changed since the last version taken in this session; the
 * baseline at load is the loaded state, so edits an earlier session saved as
 * content without a version get none (accepted MVP gap).
 */
const Y = require('yjs');
const { SCHEMA_VERSION } = require('deltos');

/**
 * @class VersionStore
 * @public
 */
class VersionStore {
	/**
	 * @param {Object} options
	 * @param {Object} options.gaia Gaia client (createGaiaClient)
	 * @param {Object} options.targets ContentStore, for `versionTarget(documentName)`: ids and writer tokens
	 */
	constructor({ gaia, targets }) {
		this.gaia = gaia;
		this.targets = targets;
		this.docs = new Map();
	}

	/**
	 * This function starts a loaded doc's bookkeeping, with its loaded state
	 * as the baseline of "changed".
	 *
	 * @method open
	 * @param {String} documentName
	 * @param {Y.Doc} ydoc
	 * @public
	 */
	open(documentName, ydoc) {
		this.docs.set(documentName, { ydoc, lastState: encode(ydoc), lastVersionId: null, pending: null, queue: Promise.resolve() });
	}

	/**
	 * This function tells whether this Y.Doc is the one open under the name,
	 * so work scheduled for a doc that was unloaded (and maybe loaded again)
	 * is dropped.
	 *
	 * @method isOpen
	 * @param {String} documentName
	 * @param {Y.Doc} ydoc
	 * @returns {Boolean}
	 * @public
	 */
	isOpen(documentName, ydoc) {
		const entry = this.docs.get(documentName);
		return entry !== undefined && entry.ydoc === ydoc;
	}

	/**
	 * @method forget
	 * @param {String} documentName
	 * @public
	 */
	forget(documentName) {
		this.docs.delete(documentName);
	}

	/**
	 * This function tells whether the doc changed since its last version.
	 *
	 * @method hasChanged
	 * @param {String} documentName
	 * @param {Y.Doc} ydoc
	 * @returns {Boolean} False for a doc that is not open
	 * @public
	 */
	hasChanged(documentName, ydoc) {
		const entry = this.docs.get(documentName);
		return entry !== undefined && entry.ydoc === ydoc && encode(ydoc) !== entry.lastState;
	}

	/**
	 * This function takes a version of the doc. Versions of one doc are taken
	 * one after the other. Without a token the doc's writer tokens are tried
	 * in turn, as for content saves.
	 *
	 * @method take
	 * @param {String} documentName
	 * @param {Y.Doc} ydoc
	 * @param {Object} options
	 * @param {String} options.kind `auto`, `named` or `restore`
	 * @param {String} [options.name] Named versions only
	 * @param {String} [options.restoredFromId] Restore versions only
	 * @param {String} [options.token] Write with this token only
	 * @param {Boolean} [options.ifChanged] Take nothing when the doc has not changed since its last version
	 * @returns {Promise<String|null>} The Docversion id; null when this doc is not open or (ifChanged) unchanged
	 * @throws {Error} When Gaia fails or accepts no token; the message holds the Gaia status only
	 * @public
	 */
	take(documentName, ydoc, options) {
		const entry = this.docs.get(documentName);
		if (!entry || entry.ydoc !== ydoc) {
			return Promise.resolve(null);
		}
		const run = entry.queue.then(() => this.write(documentName, entry, ydoc, options));
		entry.queue = run.catch(() => null);
		return run;
	}

	/**
	 * This function returns the checkpoint an agent session opens on (contract §3.1): the last version taken
	 * in this session when the doc has not changed since, else a new `checkpoint` version for the request.
	 * A doc with no version taken since it was loaded gets a new one, since agent work must have a way back.
	 *
	 * @method checkpoint
	 * @param {String} documentName
	 * @param {Y.Doc} ydoc
	 * @param {String|null} requestId The Docassist id the session works for; null for an API content write (D-041)
	 * @param {String} [token] Write with this token only (an API content write's caller); any writer's by default
	 * @returns {Promise<String|null>} The Docversion id; null when this doc is not open
	 * @throws {Error} When Gaia fails or accepts no writer token
	 * @public
	 */
	checkpoint(documentName, ydoc, requestId, token) {
		const entry = this.docs.get(documentName);
		if (!entry || entry.ydoc !== ydoc) {
			return Promise.resolve(null);
		}
		const run = entry.queue.then(() => {
			if (entry.lastVersionId !== null && encode(ydoc) === entry.lastState) {
				return entry.lastVersionId;
			}
			return this.write(documentName, entry, ydoc, { kind: 'checkpoint', requestId, token });
		});
		entry.queue = run.catch(() => null);
		return run;
	}

	/**
	 * @method write
	 * @param {String} documentName
	 * @param {Object} entry
	 * @param {Y.Doc} ydoc
	 * @param {Object} options
	 * @returns {Promise<String|null>}
	 * @private
	 */
	async write(documentName, entry, ydoc, { kind, name, restoredFromId, requestId, token, ifChanged = false }) {
		const target = this.targets.versionTarget(documentName);
		const state = encode(ydoc);
		if (!target || this.docs.get(documentName) !== entry || (ifChanged && state === entry.lastState)) {
			return null;
		}
		const { docId, projectId, writers } = target;
		// The saved snapshot is kept across tokens and retries of the same state, so a failed version row
		// does not leave a second Docversionstate.
		let stateId = entry.pending?.state === state ? entry.pending.stateId : null;
		const save = async (writeToken) => {
			if (stateId === null) {
				stateId = await this.gaia.createVersionState(writeToken, { docId, projectId, state, byteSize: state.length });
				entry.pending = { state, stateId };
			}
			return this.gaia.createVersion(writeToken, {
				docId, projectId, stateId, kind, name, restoredFromId, requestId, schemaVersion: SCHEMA_VERSION
			});
		};
		let versionId;
		if (token !== undefined) {
			versionId = await save(token);
		} else {
			const { accepted, value } = await writers.firstAccepted(save);
			if (!accepted) {
				throw new Error('no writer token was accepted');
			}
			versionId = value;
		}
		entry.lastState = state;
		entry.lastVersionId = versionId;
		entry.pending = null;
		return versionId;
	}
}

/**
 * @method encode
 * @param {Y.Doc} ydoc
 * @returns {String} The doc's full state, base64
 * @private
 */
function encode(ydoc) {
	return Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString('base64');
}

module.exports = { VersionStore };
