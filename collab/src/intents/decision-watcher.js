/**
 * Tells an agent session when a person decides one of its suggestions
 * (contract §1.7 `suggestion`, §2.3). Judges each Yjs update of its own, not
 * coalesced: the editor commits each accept or reject as one transaction.
 * Removals by the server itself (origin `agent:<id>`) are not decisions; an id
 * that leaves through a restore is `rejected`, by the requester.
 */
const { editorJson } = require('deltos');
const { suggestionFrame } = require('./intent-messages');
const { classifyOrigin } = require('./feed-origin');
const { decisionsBetween, ownedSuggestions } = require('./suggestion-decisions');

/**
 * @class DecisionWatcher
 * @public
 */
class DecisionWatcher {
	/**
	 * @param {Object} options
	 * @param {Y.Doc} options.document
	 * @param {{id: String, requestId: String, actedFor: String}} options.record The session
	 * @param {Function} options.send function(frame) sends a JSON frame to the agent
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ document, record, send, logger = console }) {
		Object.assign(this, { document, record, send, logger });
		this.owned = new Map();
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
	 * @method stop
	 * @public
	 */
	stop() {
		this.document.off('update', this.listener);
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
			if (this.owned.size === 0 && kind === 'person') {
				return;
			}
			const after = editorJson(this.document);
			const now = ownedSuggestions(after, this.record.requestId);
			// A person is an editor connection (it has a user id); other server-side transactions decide nothing.
			if ((kind === 'person' && userId !== null) || kind === 'restore') {
				const by = kind === 'restore' ? this.record.actedFor : userId;
				for (const { id, state } of decisionsBetween(this.owned, now, after)) {
					this.send(suggestionFrame({ id, state: kind === 'restore' ? 'rejected' : state, by }));
				}
			}
			this.owned = now;
		} catch (error) {
			this.logger.error(`collab: suggestion decisions not read (${error.name})`);
		}
	}
}

module.exports = { DecisionWatcher };
