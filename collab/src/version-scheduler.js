/**
 * When the collab server takes `auto` versions (contract §3.1): after a quiet
 * time without changes, when the last client leaves and before a doc is
 * unloaded, and only if the doc changed since its last version and is not
 * locked. A failed auto version is logged and retried with back-off; it never
 * blocks editing or the content save. A `restore` version that could not be
 * saved right after its restore is retried the same way.
 */
const { RenderScheduler } = require('./render-scheduler');

/**
 * @class VersionScheduler
 * @public
 */
class VersionScheduler {
	/**
	 * @param {Object} options
	 * @param {Object} options.versions VersionStore
	 * @param {Function} options.isLocked function(documentName), whether Gaia last said the doc is locked
	 * @param {Number} options.idleMs Quiet time before an auto version
	 * @param {Object} options.retry SaveRetry of its own, the back-off of failed auto versions
	 * @param {Object} options.restoreRetry SaveRetry of its own, the back-off of failed restore versions
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ versions, isLocked, idleMs, retry, restoreRetry, logger = console }) {
		this.versions = versions;
		this.isLocked = isLocked;
		this.retry = retry;
		this.restoreRetry = restoreRetry;
		// Document name to the version id of the latest restore whose version is still to be saved.
		this.pendingRestores = new Map();
		this.logger = logger;
		// The same per-doc idle timer the renders use, with its own timers.
		this.idle = new RenderScheduler({ idleMs, onIdle: (documentName, document) => this.tryAuto(documentName, document) });
	}

	/**
	 * This function starts a loaded doc's bookkeeping; its state now is the
	 * baseline of "changed".
	 *
	 * @method open
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @public
	 */
	open(documentName, document) {
		this.versions.open(documentName, document);
	}

	/**
	 * This function (re)starts the doc's idle timer after a change.
	 *
	 * @method changed
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @public
	 */
	changed(documentName, document) {
		this.idle.changed(documentName, document);
	}

	/**
	 * This function takes the version due when the last client leaves.
	 *
	 * @method lastLeft
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @returns {Promise<void>}
	 * @public
	 */
	lastLeft(documentName, document) {
		this.idle.cancel(documentName);
		return this.tryAuto(documentName, document);
	}

	/**
	 * This function takes the version due before the doc leaves memory. It is
	 * not retried: the doc's bookkeeping goes with it. The idle timer stays
	 * until `forget`, in case a client comes back and the doc stays loaded.
	 *
	 * @method beforeUnload
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @returns {Promise<void>}
	 * @public
	 */
	beforeUnload(documentName, document) {
		return this.tryAuto(documentName, document, false);
	}

	/**
	 * This function stops the timers of an unloaded doc and drops its versions' bookkeeping.
	 *
	 * @method forget
	 * @param {String} documentName
	 * @public
	 */
	forget(documentName) {
		this.idle.cancel(documentName);
		this.retry.cancel(documentName);
		this.restoreRetry.cancel(documentName);
		this.pendingRestores.delete(documentName);
		this.versions.forget(documentName);
	}

	/**
	 * This function retries, with back-off and the doc's writer tokens, the
	 * `restore` version of a restore whose version could not be saved. Only
	 * the latest restore of a doc is kept; the version holds the doc as it is
	 * when the retry runs.
	 *
	 * @method retryRestore
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @param {String} restoredFromId The version that was restored
	 * @public
	 */
	retryRestore(documentName, document, restoredFromId) {
		if (!this.versions.isOpen(documentName, document)) {
			return;
		}
		this.pendingRestores.set(documentName, restoredFromId);
		this.restoreRetry.schedule(documentName, false, () => this.tryRestore(documentName, document));
	}

	/**
	 * This function drops the pending restore version of a doc, because a
	 * later restore saved its own version and supersedes it.
	 *
	 * @method clearRestore
	 * @param {String} documentName
	 * @public
	 */
	clearRestore(documentName) {
		this.restoreRetry.cancel(documentName);
		this.pendingRestores.delete(documentName);
	}

	/**
	 * @method tryRestore
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @returns {Promise<void>}
	 * @private
	 */
	async tryRestore(documentName, document) {
		const restoredFromId = this.pendingRestores.get(documentName);
		if (restoredFromId === undefined || !this.versions.isOpen(documentName, document)) {
			return;
		}
		try {
			await this.versions.take(documentName, document, { kind: 'restore', restoredFromId });
			if (this.pendingRestores.get(documentName) === restoredFromId) {
				this.pendingRestores.delete(documentName);
				this.restoreRetry.cancel(documentName);
			}
		} catch (error) {
			this.logger.error(`collab: ${documentName} restore version not saved (${error.message})`);
		}
		if (this.pendingRestores.has(documentName)) {
			this.restoreRetry.schedule(documentName, false, () => this.tryRestore(documentName, document));
		}
	}

	/**
	 * This function takes an auto version if the doc changed and is not
	 * locked. A failure is logged with the doc name and the Gaia status only,
	 * never thrown, and retried unless `retryOnFailure` is false.
	 *
	 * @method tryAuto
	 * @param {String} documentName
	 * @param {Y.Doc} document
	 * @param {Boolean} [retryOnFailure]
	 * @returns {Promise<void>}
	 * @private
	 */
	async tryAuto(documentName, document, retryOnFailure = true) {
		if (this.isLocked(documentName) || !this.versions.hasChanged(documentName, document)) {
			this.retry.cancel(documentName);
			return;
		}
		try {
			await this.versions.take(documentName, document, { kind: 'auto', ifChanged: true });
			this.retry.cancel(documentName);
		} catch (error) {
			this.logger.error(`collab: ${documentName} auto version not saved (${error.message})`);
			if (retryOnFailure && this.versions.isOpen(documentName, document)) {
				this.retry.schedule(documentName, false, () => this.tryAuto(documentName, document));
			}
		}
	}
}

module.exports = { VersionScheduler };
