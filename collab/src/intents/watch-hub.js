/**
 * The open watches and the loaded docs they hear of (contract §1.11). Each
 * watch reads a loaded doc with its own token: when the doc loads, when the
 * watch opens, on every access re-check (D-023) and every `refreshMs` (Gaia
 * does not report every change of a mode or a token). A doc has an activity
 * monitor only while some watch is told of its activity, and its activity
 * goes to those watches.
 */
const { parseDocumentName } = require('../access');
const { ActivityMonitor } = require('./activity-monitor');

/** Time between two reads of the loaded docs for the watches, besides the reads Gaia's notices start. */
const DEFAULT_REFRESH_MS = 300000;

/**
 * @class WatchHub
 * @public
 */
class WatchHub {
	/**
	 * @param {Object} options
	 * @param {Function} options.readDoc async function(token, docId) → `{projectId, aiMode}` or null (watch-access)
	 * @param {Function} options.findDocument function(documentName) → the loaded Y.Doc, if any
	 * @param {Function} options.loadedNames function() → the names of the loaded documents
	 * @param {Function} options.view function(Y.Doc) → `{blocks}` (doc-view)
	 * @param {Number} options.intervalMs COLLAB_ACTIVITY_INTERVAL_MS
	 * @param {Number} [options.refreshMs] Time between two reads of every loaded doc for every watch
	 * @param {Object} [options.timers] For the monitors; a fake clock in tests
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ readDoc, findDocument, loadedNames, view, intervalMs, refreshMs = DEFAULT_REFRESH_MS, timers, logger = console }) {
		Object.assign(this, { readDoc, findDocument, loadedNames, view, intervalMs, refreshMs, timers, logger });
		this.watches = new Set();
		this.monitors = new Map();
		this.refreshTimer = null;
	}

	/**
	 * @property count
	 * @type {Number} Open watches
	 * @public
	 */
	get count() {
		return this.watches.size;
	}

	/**
	 * This function adds an opened watch at once (it counts toward the limit
	 * from now on) and reads the loaded docs for it.
	 *
	 * @method add
	 * @param {WatchSession} watch
	 * @returns {Promise<void>} Settles once the loaded docs were read; never rejects
	 * @public
	 */
	add(watch) {
		this.watches.add(watch);
		if (this.refreshTimer === null) {
			this.refreshTimer = setInterval(() => this.refreshAll(), this.refreshMs);
			this.refreshTimer.unref?.();
		}
		return this.readLoaded([watch]);
	}

	/**
	 * This function drops an ended watch, and the monitors only it needed.
	 *
	 * @method remove
	 * @param {WatchSession} watch
	 * @public
	 */
	remove(watch) {
		if (this.watches.delete(watch)) {
			[...this.monitors.keys()].forEach((documentName) => this.syncMonitor(documentName));
		}
		if (this.watches.size === 0) {
			this.stopRefresh();
		}
	}

	/**
	 * This function reads a doc that loaded for every watch.
	 *
	 * @method loaded
	 * @param {String} documentName
	 * @returns {Promise<void>}
	 * @public
	 */
	loaded(documentName) {
		return this.refresh([...this.watches], documentName);
	}

	/**
	 * This function reads a doc again for every watch, after Gaia reported a
	 * change of its access (D-023); a deleted doc is forgotten without asking.
	 *
	 * @method recheck
	 * @param {String} documentName
	 * @param {String} reason locked, unlocked, deleted or access
	 * @returns {Promise<void>}
	 * @public
	 */
	async recheck(documentName, reason) {
		if (reason === 'deleted') {
			this.forget(documentName);
			return;
		}
		await this.refresh([...this.watches], documentName);
	}

	/**
	 * This function stops the monitor of an unloaded document, and forgets
	 * the doc unless it is loaded again.
	 *
	 * @method unloaded
	 * @param {String} documentName
	 * @public
	 */
	unloaded(documentName) {
		if (this.findDocument(documentName) === undefined) {
			this.forget(documentName);
		} else {
			this.syncMonitor(documentName);
		}
	}

	/**
	 * This function ends every watch, when the server stops.
	 *
	 * @method closeAll
	 * @public
	 */
	closeAll() {
		this.stopRefresh();
		this.each((watch) => watch.shutdown(), 'not ended');
		this.watches.clear();
		this.monitors.forEach((monitor) => monitor.stop());
		this.monitors.clear();
	}

	/**
	 * @method refreshAll
	 * @returns {Promise<void>}
	 * @private
	 */
	refreshAll() {
		return this.readLoaded([...this.watches]);
	}

	/**
	 * @method readLoaded
	 * @param {Array<WatchSession>} watches
	 * @returns {Promise<void>}
	 * @private
	 */
	async readLoaded(watches) {
		await Promise.all([...this.loadedNames()].map((documentName) => this.refresh(watches, documentName)));
	}

	/**
	 * @method stopRefresh
	 * @private
	 */
	stopRefresh() {
		if (this.refreshTimer !== null) {
			clearInterval(this.refreshTimer);
			this.refreshTimer = null;
		}
	}

	/**
	 * This function reads a loaded doc with each watch's token. A read Gaia
	 * cannot answer keeps what the watch knew of the doc; a read that finishes
	 * after a later one started is dropped, so the newest answer wins.
	 *
	 * @method refresh
	 * @param {Array<WatchSession>} watches
	 * @param {String} documentName
	 * @returns {Promise<void>}
	 * @private
	 */
	async refresh(watches, documentName) {
		const docId = parseDocumentName(documentName);
		if (docId === null) {
			return;
		}
		await Promise.all(watches.map(async (watch) => {
			const read = watch.startRead(docId);
			try {
				const doc = await this.readDoc(watch.token, docId);
				if (this.watches.has(watch)) {
					watch.setDoc(docId, this.findDocument(documentName) === undefined ? null : doc, read);
				}
			} catch (error) {
				this.logger.error(`collab: watch ${watch.id} did not read ${documentName} (${error.name})`);
			}
		}));
		this.syncMonitor(documentName);
	}

	/**
	 * @method forget
	 * @param {String} documentName
	 * @private
	 */
	forget(documentName) {
		const docId = parseDocumentName(documentName);
		if (docId !== null) {
			this.watches.forEach((watch) => watch.forgetDoc(docId));
		}
		this.syncMonitor(documentName);
	}

	/**
	 * This function runs a monitor on the loaded document while some watch is
	 * told of its activity, and stops it otherwise. A monitor on a document
	 * object that was unloaded is replaced.
	 *
	 * @method syncMonitor
	 * @param {String} documentName
	 * @private
	 */
	syncMonitor(documentName) {
		const docId = parseDocumentName(documentName);
		const document = this.findDocument(documentName);
		const wanted = document !== undefined && [...this.watches].some((watch) => watch.wantsActivity(docId));
		const monitor = this.monitors.get(documentName);
		if (monitor && (!wanted || !monitor.isOn(document))) {
			monitor.stop();
			this.monitors.delete(documentName);
		}
		if (wanted && !this.monitors.has(documentName)) {
			const created = new ActivityMonitor({
				document,
				docId,
				view: this.view,
				intervalMs: this.intervalMs,
				onActivity: (activity) => this.notify(activity),
				timers: this.timers,
				logger: this.logger
			});
			try {
				created.start();
				this.monitors.set(documentName, created);
			} catch (error) {
				created.stop();
				this.logger.error(`collab: activity of ${documentName} not watched (${error.name})`);
			}
		}
	}

	/**
	 * @method notify
	 * @param {{docId: String, by: Array<String>, at: String}} activity
	 * @private
	 */
	notify(activity) {
		this.each((watch) => watch.notify(activity), 'not told of activity');
	}

	/**
	 * This function calls a function for each watch, so that one watch that
	 * fails (a socket half closed) neither stops the others nor escapes a timer.
	 *
	 * @method each
	 * @param {Function} call function(watch)
	 * @param {String} failure What a failure is logged as
	 * @private
	 */
	each(call, failure) {
		[...this.watches].forEach((watch) => {
			try {
				call(watch);
			} catch (error) {
				this.logger.error(`collab: watch ${watch.id} ${failure} (${error.name})`);
			}
		});
	}
}

module.exports = { WatchHub };
