/**
 * Persistence of the collab server: loads a doc's Yjs state from its Gaia
 * Doccontent row and saves it back with a connected writer's token. Gaia is
 * the only storage (D-022); this module keeps per-doc bookkeeping in memory
 * only while the doc is loaded.
 */
const Y = require('yjs');
const { WriterTokens } = require('./writer-tokens');
const { renderContent } = require('deltos');
const { upsertContent } = require('./doccontent-upsert');

/**
 * @class ContentStore
 * @public
 */
class ContentStore {
	/**
	 * @param {Object} options
	 * @param {Object} options.gaia Gaia client (createGaiaClient)
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ gaia, logger = console }) {
		this.gaia = gaia;
		this.logger = logger;
		this.docs = new Map();
	}

	/**
	 * This function starts fresh bookkeeping for a doc being loaded, so
	 * nothing is carried over from an earlier load of the same doc.
	 *
	 * @method open
	 * @param {String} documentName
	 * @param {{docId: String, projectId: String, locked: Boolean}} doc
	 * @public
	 */
	open(documentName, doc) {
		this.docs.delete(documentName);
		return this.register(documentName, doc);
	}

	/**
	 * This function records a doc that a client opened, unless it is known.
	 *
	 * @method register
	 * @param {String} documentName
	 * @param {{docId: String, projectId: String}} doc
	 * @public
	 */
	register(documentName, { docId, projectId, locked }) {
		if (!this.docs.has(documentName)) {
			this.docs.set(documentName, {
				docId,
				projectId,
				locked: locked === true,
				contentId: null,
				savedState: null,
				renderedState: null,
				writers: new WriterTokens(),
				queue: Promise.resolve()
			});
		}
		return this.docs.get(documentName);
	}

	/**
	 * @method has
	 * @param {String} documentName
	 * @returns {Boolean}
	 * @public
	 */
	has(documentName) {
		return this.docs.has(documentName);
	}

	/**
	 * This function tells whether Gaia last said the doc is locked.
	 *
	 * @method isLocked
	 * @param {String} documentName
	 * @returns {Boolean} False for a doc that is not loaded
	 * @public
	 */
	isLocked(documentName) {
		return this.docs.get(documentName)?.locked === true;
	}

	/**
	 * This function records the lock state from a Gaia answer.
	 *
	 * @method setLocked
	 * @param {String} documentName
	 * @param {Boolean} locked
	 * @public
	 */
	setLocked(documentName, locked) {
		const entry = this.docs.get(documentName);
		if (entry) {
			entry.locked = locked === true;
		}
	}

	/**
	 * @method addWriter
	 * @param {String} documentName
	 * @param {String} socketId
	 * @param {String} token
	 * @public
	 */
	addWriter(documentName, socketId, token) {
		this.docs.get(documentName)?.writers.add(socketId, token);
	}

	/**
	 * This function stops saving with a token whose connection may no longer
	 * write.
	 *
	 * @method removeWriter
	 * @param {String} documentName
	 * @param {String} token
	 * @public
	 */
	removeWriter(documentName, token) {
		this.docs.get(documentName)?.writers.drop(token);
	}

	/**
	 * @method leave
	 * @param {String} documentName
	 * @param {String} socketId
	 * @public
	 */
	leave(documentName, socketId) {
		this.docs.get(documentName)?.writers.leave(socketId);
	}

	/**
	 * This function tells whether a person with write access is connected to the doc.
	 *
	 * @method hasConnectedWriter
	 * @param {String} documentName
	 * @returns {Boolean}
	 * @public
	 */
	hasConnectedWriter(documentName) {
		return this.docs.get(documentName)?.writers.hasConnected() === true;
	}

	/**
	 * This function drops the bookkeeping of an unloaded doc.
	 *
	 * @method forget
	 * @param {String} documentName
	 * @public
	 */
	forget(documentName) {
		this.docs.delete(documentName);
	}

	/**
	 * This function reads the stored Yjs state of a doc.
	 *
	 * @method load
	 * @param {String} documentName A registered doc
	 * @param {String} token Token of the user opening the doc
	 * @returns {Promise<Uint8Array|null>} The state, or null when the doc has none yet
	 * @public
	 */
	async load(documentName, token) {
		const entry = this.docs.get(documentName);
		const content = await this.gaia.findContent(token, entry.docId);
		if (!content) {
			return null;
		}
		entry.contentId = content.id;
		entry.savedState = content.state;
		entry.renderedState = content.html === null ? null : content.state;
		return content.state ? new Uint8Array(Buffer.from(content.state, 'base64')) : null;
	}

	/**
	 * This function saves a doc's state, and its html and plain text when
	 * `render` is set. Saves of one doc run one after the other; a save that
	 * would write nothing new is skipped.
	 *
	 * @method save
	 * @param {String} documentName
	 * @param {Y.Doc} ydoc
	 * @param {Object} [options]
	 * @param {Boolean} [options.render] Also write html and plainText
	 * @returns {Promise<Boolean>} Whether Gaia has the doc's current state afterwards
	 * @public
	 */
	save(documentName, ydoc, { render = false } = {}) {
		const entry = this.docs.get(documentName);
		if (!entry) {
			return Promise.resolve(false);
		}
		const run = entry.queue.then(() => this.write(entry, ydoc, render));
		entry.queue = run.catch(() => null);
		return run;
	}

	/**
	 * This function makes a change and saves it, rendered, with one token
	 * only (an API client's content write, ADR D-041), in the doc's save
	 * queue: no other save of the doc runs between the change and its save,
	 * and when Gaia does not take it, `revert` runs before the next one, so
	 * no other writer's token ever saves it.
	 *
	 * @method saveChange
	 * @param {String} documentName A loaded doc
	 * @param {Y.Doc} ydoc
	 * @param {Object} options
	 * @param {String} options.token The only token the save is made with
	 * @param {Function} options.change Makes the change; what it throws is thrown, nothing saved
	 * @param {Function} options.revert Takes the change back after a failed save
	 * @returns {Promise<void>}
	 * @throws {Error} From `change`, or Gaia's error (with `status`) after `revert`
	 * @public
	 */
	saveChange(documentName, ydoc, { token, change, revert }) {
		const entry = this.docs.get(documentName);
		if (!entry) {
			return Promise.reject(new Error('doc not loaded'));
		}
		const run = entry.queue.then(async () => {
			change();
			try {
				await this.write(entry, ydoc, true, token);
			} catch (error) {
				revert();
				throw error;
			}
		});
		entry.queue = run.catch(() => null);
		return run;
	}

	/**
	 * @method write
	 * @param {Object} entry
	 * @param {Y.Doc} ydoc
	 * @param {Boolean} render
	 * @param {String} [token] Write with this token only, throwing Gaia's error; any writer's by default
	 * @returns {Promise<Boolean>}
	 * @private
	 */
	async write(entry, ydoc, render, token) {
		const state = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString('base64');
		const stateChanged = state !== entry.savedState;
		const renderChanged = render && state !== entry.renderedState;
		if (!stateChanged && !renderChanged) {
			return true;
		}
		const attributes = { state, byteSize: state.length };
		if (renderChanged) {
			Object.assign(attributes, this.rendered(entry, ydoc));
		}
		if (token !== undefined) {
			entry.contentId = await upsertContent(this.gaia, token, entry, attributes);
		} else if (!(await this.writeWithAnyWriter(entry, attributes))) {
			return false;
		}
		entry.savedState = state;
		if (attributes.html !== undefined) {
			entry.renderedState = state;
		}
		return true;
	}

	/**
	 * @method rendered
	 * @param {Object} entry
	 * @param {Y.Doc} ydoc
	 * @returns {Object} `{html, plainText}`, or `{}` when the content does not fit the schema
	 * @private
	 */
	rendered(entry, ydoc) {
		try {
			return renderContent(ydoc);
		} catch (error) {
			this.logger.error(`collab: doc ${entry.docId} not rendered (${error.name})`);
			return {};
		}
	}

	/**
	 * This function writes with the first writer token Gaia accepts; a token
	 * refused with 401 or 403 is dropped and the next one tried.
	 *
	 * @method writeWithAnyWriter
	 * @param {Object} entry
	 * @param {Object} attributes
	 * @returns {Promise<Boolean>} False when no writer token was accepted
	 * @private
	 */
	async writeWithAnyWriter(entry, attributes) {
		const { accepted, value } = await entry.writers.firstAccepted((token) => upsertContent(this.gaia, token, entry, attributes));
		if (!accepted) {
			this.logger.error(`collab: doc ${entry.docId} not saved, no writer token was accepted`);
			return false;
		}
		entry.contentId = value;
		return true;
	}

	/**
	 * This function gives what a version of the doc is written with: its ids
	 * and its writer tokens (shared, so a token refused by one is not tried
	 * by the other).
	 *
	 * @method versionTarget
	 * @param {String} documentName
	 * @returns {{docId: String, projectId: String, writers: WriterTokens}|null} Null for a doc that is not loaded
	 * @public
	 */
	versionTarget(documentName) {
		const entry = this.docs.get(documentName);
		return entry ? { docId: entry.docId, projectId: entry.projectId, writers: entry.writers } : null;
	}
}

module.exports = { ContentStore };
