/**
 * Detects what becomes of an agent session's suggestions (contract §1.7
 * `suggestion`, §2.3) and reports each outcome. Judges each Yjs update of its
 * own, not coalesced: the editor commits each accept or reject as one
 * transaction.
 *
 * - A person's update decides: `accepted`, `edited` or `rejected`, by them.
 *   An accept is held until the same connection's next update, or
 *   `editWindowMs`: if that update changes the blocks the accepted content is
 *   in, the accept was implicit and is reported as `edited`.
 * - The session's own transactions (origin `agent:<id>`: `stream.cancel`, the
 *   end of a stream's lease or of the session) remove ids as `expired`.
 * - A restore rejects, by the requester.
 * - In an owner-only session (D-039), an update of anyone but `actedFor`
 *   decides nothing: OwnerOnlyGuard undoes it.
 * - Other server-side transactions decide nothing.
 */
const { editorJson } = require('deltos');
const { classifyOrigin } = require('./feed-origin');
const { decisionsBetween, ownedSuggestions } = require('./suggestion-decisions');
const { acceptedBlockIds, blockSnapshot, snapshotChanged } = require('./implicit-accept');

const EDIT_WINDOW_MS = 1000;

/**
 * @class DecisionWatcher
 * @public
 */
class DecisionWatcher {
	/**
	 * @param {Object} options
	 * @param {Y.Doc} options.document
	 * @param {{id: String, requestId: String, actedFor: String, ownerOnly: Boolean}} options.record The session
	 * @param {Function} options.report function({id, state, by, token, connection}) reports one outcome
	 * @param {Number} [options.editWindowMs] How long an accept waits for the edit of an implicit accept
	 * @param {{setTimeout: Function, clearTimeout: Function}} [options.timers]
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ document, record, report, editWindowMs = EDIT_WINDOW_MS, timers = { setTimeout, clearTimeout }, logger = console }) {
		Object.assign(this, { document, record, report, editWindowMs, timers, logger });
		this.owned = new Map();
		this.held = [];
		this.listener = (_update, origin) => this.onUpdate(origin);
	}

	/**
	 * @method start
	 * @public
	 */
	start() {
		this.owned = ownedSuggestions(editorJson(this.document), this.record.requestId);
		this.document.on('update', this.listener);
	}

	/**
	 * This function stops watching; accepts still held are reported as `accepted`.
	 *
	 * @method stop
	 * @public
	 */
	stop() {
		this.document.off('update', this.listener);
		for (const accept of this.held) {
			this.release(accept, 'accepted');
		}
	}

	/**
	 * @method onUpdate
	 * @param {*} origin Yjs transaction origin
	 * @private
	 */
	onUpdate(origin) {
		try {
			const { kind, userId } = classifyOrigin(origin, this.record.id);
			// A person's edit can neither decide nor create a suggestion we don't own: skip the document read.
			if (this.owned.size === 0 && kind === 'person' && this.held.length === 0) {
				return;
			}
			const after = editorJson(this.document);
			this.settleHeld(origin, after);
			const now = ownedSuggestions(after, this.record.requestId);
			// A person is an editor connection (it has a user id); other server-side transactions decide nothing.
			if ((kind === 'person' && userId !== null && this.mayDecide(userId)) || kind === 'restore' || kind === 'self') {
				for (const { id, state } of decisionsBetween(this.owned, now, after)) {
					this.decide({ id, state, kind, userId, origin, after });
				}
			}
			this.owned = now;
		} catch (error) {
			this.logger.error(`collab: suggestion decisions not read (${error.name})`);
		}
	}

	/**
	 * @method mayDecide
	 * @param {String} userId A person
	 * @returns {Boolean} Whether that person's update may decide the session's suggestions (§2.3)
	 * @private
	 */
	mayDecide(userId) {
		return this.record.ownerOnly !== true || userId === this.record.actedFor;
	}

	/**
	 * This function reports one suggestion that left the doc, or holds it when a person accepted it.
	 *
	 * @method decide
	 * @param {Object} found `id`, `state` (from the doc), `kind`, `userId`, `origin`, `after` (the doc now)
	 * @private
	 */
	decide({ id, state, kind, userId, origin, after }) {
		if (kind === 'restore') {
			this.safeReport({ id, state: 'rejected', by: this.record.actedFor, token: null, connection: null });
			return;
		}
		if (kind === 'self') {
			this.safeReport({ id, state: 'expired', by: null, token: null, connection: null });
			return;
		}
		const token = origin?.context?.token ?? null;
		const decision = { id, state, by: userId, token, connection: origin };
		const blockIds = state === 'accepted' ? acceptedBlockIds(this.owned.get(id)) : [];
		if (blockIds.length === 0) {
			this.safeReport(decision);
			return;
		}
		const accept = { ...decision, snapshot: blockSnapshot(after, blockIds), timer: null };
		accept.timer = this.timers.setTimeout(() => this.release(accept, 'accepted'), this.editWindowMs);
		this.held.push(accept);
	}

	/**
	 * This function settles the accepts held for the update's connection on its next update. Accepts held for
	 * other connections take the update into their snapshot, so only their own connection's edit counts.
	 *
	 * @method settleHeld
	 * @param {*} origin The update's origin
	 * @param {Object} after The doc after the update
	 * @private
	 */
	settleHeld(origin, after) {
		for (const accept of [...this.held]) {
			if (accept.connection === origin) {
				this.release(accept, snapshotChanged(accept.snapshot, after) ? 'edited' : 'accepted');
			} else {
				accept.snapshot = blockSnapshot(after, [...accept.snapshot.keys()]);
			}
		}
	}

	/**
	 * @method release
	 * @param {Object} accept A held accept
	 * @param {String} state `accepted` or `edited`
	 * @private
	 */
	release(accept, state) {
		this.timers.clearTimeout(accept.timer);
		this.held = this.held.filter((held) => held !== accept);
		const { id, by, token, connection } = accept;
		this.safeReport({ id, state, by, token, connection });
	}

	/**
	 * @method safeReport
	 * @param {Object} decision
	 * @private
	 */
	safeReport(decision) {
		try {
			this.report(decision);
		} catch (error) {
			this.logger.error(`collab: suggestion decision not reported (${error.name})`);
		}
	}
}

module.exports = { DecisionWatcher, EDIT_WINDOW_MS };
