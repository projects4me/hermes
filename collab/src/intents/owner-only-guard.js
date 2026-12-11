/**
 * Keeps the decision on an owner-only suggestion (contract §2.3, D-039) with
 * the person it was made for. A person's update that removes the id of a
 * suggestion marked `ownerOnly` (an accept, a reject, an implicit accept,
 * deleting around it) when that person is not the suggestion's `actedFor` is
 * undone by the server, and that connection is told `suggestion.refused` for
 * each id. It watches a doc for as long as the doc is loaded, whether or not
 * an agent is connected: suggestions outlive the session that wrote them.
 */
const Y = require('yjs');
const { EDITOR_FIELD, editorJson } = require('deltos');
const { PROPOSED_BLOCK, SUGGESTION_DELETE, SUGGESTION_INSERT } = require('./accepted-view');
const { personIdOf } = require('./feed-origin');
const { suggestionRefusedMessage } = require('../client-messages');

/** Docs already guarded, so a doc loaded again gets one guard only. */
const guarded = new WeakSet();

/**
 * This function records the owner of one suggestion part, when it is owner-only.
 *
 * @method recordOwner
 * @param {Map<String, String|null>} owners
 * @param {Object} attrs The suggestion attributes (§2.2)
 * @private
 */
function recordOwner(owners, attrs) {
	if (attrs?.ownerOnly !== true || typeof attrs.id !== 'string' || attrs.id === '') {
		return;
	}
	owners.set(attrs.id, typeof attrs.actedFor === 'string' && attrs.actedFor !== '' ? attrs.actedFor : null);
}

/**
 * This function collects the owner-only suggestions inside a list of nodes.
 *
 * @method collectOwners
 * @param {Array<Object>} nodes ProseMirror JSON nodes
 * @param {Map<String, String|null>} owners
 * @private
 */
function collectOwners(nodes, owners) {
	for (const node of nodes || []) {
		if (node.type === PROPOSED_BLOCK) {
			recordOwner(owners, node.attrs);
		}
		for (const mark of node.marks || []) {
			if (mark.type === SUGGESTION_INSERT || mark.type === SUGGESTION_DELETE) {
				recordOwner(owners, mark.attrs);
			}
		}
		collectOwners(node.content, owners);
	}
}

/**
 * @method ownerOnlySuggestions
 * @param {Object} doc ProseMirror JSON of the doc
 * @returns {Map<String, String|null>} Owner-only suggestion id → the user it was made for (`actedFor`)
 * @public
 */
function ownerOnlySuggestions(doc) {
	const owners = new Map();
	collectOwners(doc.content, owners);
	return owners;
}

/**
 * @method refusedIds
 * @param {Map<String, String|null>} before Owner-only suggestions before the update
 * @param {Map<String, String|null>} after Owner-only suggestions after the update
 * @param {String} userId The person whose update it is
 * @returns {Array<String>} The ids the update removed that were not made for that person
 * @public
 */
function refusedIds(before, after, userId) {
	return [...before].filter(([id, owner]) => !after.has(id) && owner !== userId).map(([id]) => id);
}

/**
 * @class OwnerOnlyGuard
 * @public
 */
class OwnerOnlyGuard {
	/**
	 * @param {Object} options
	 * @param {Y.Doc} options.document
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ document, logger = console }) {
		this.document = document;
		this.logger = logger;
		this.fragment = document.getXmlFragment(EDITOR_FIELD);
		this.owners = new Map();
		// Tracks one person transaction at a time: its origin is added when it begins and removed when it ends.
		this.undo = new Y.UndoManager(this.fragment, { trackedOrigins: new Set(), captureTimeout: 0 });
		this.onBefore = (transaction) => this.track(transaction);
		this.onAfter = (transaction) => this.check(transaction);
	}

	/**
	 * @method start
	 * @public
	 */
	start() {
		this.owners = ownerOnlySuggestions(editorJson(this.document));
		this.document.on('beforeTransaction', this.onBefore);
		// Registered after the UndoManager's own handler, so the transaction's stack item exists when it runs.
		this.document.on('afterTransaction', this.onAfter);
	}

	/**
	 * @method track
	 * @param {Y.Transaction} transaction
	 * @private
	 */
	track(transaction) {
		if (personIdOf(transaction.origin) !== null) {
			this.undo.trackedOrigins.add(transaction.origin);
		}
	}

	/**
	 * This function undoes a person's transaction that removed owner-only suggestions made for someone else,
	 * then keeps the list of owner-only suggestions current.
	 *
	 * @method check
	 * @param {Y.Transaction} transaction
	 * @private
	 */
	check(transaction) {
		const { origin } = transaction;
		const userId = personIdOf(origin);
		this.undo.trackedOrigins.delete(origin);
		try {
			const changed = transaction.changedParentTypes.has(this.fragment);
			// A person's edit, with no owner-only suggestion in the doc, cannot remove one: skip the document read.
			if (changed && (userId === null || this.owners.size > 0)) {
				const now = ownerOnlySuggestions(editorJson(this.document));
				const refused = userId === null ? [] : refusedIds(this.owners, now, userId);
				if (refused.length > 0) {
					this.refuse(origin, refused);
				} else {
					this.owners = now;
				}
			}
		} catch (error) {
			this.logger.error(`collab: owner-only suggestions not checked (${error.name})`);
		} finally {
			this.undo.clear();
		}
	}

	/**
	 * This function undoes the transaction (its stack item is the only one) and tells its connection.
	 *
	 * @method refuse
	 * @param {Object} connection The person's connection (the transaction origin)
	 * @param {Array<String>} ids
	 * @private
	 */
	refuse(connection, ids) {
		if (this.undo.undo() === null) {
			this.logger.error(`collab: owner-only suggestions removed and not restored (${ids.join(', ')})`);
			this.owners = ownerOnlySuggestions(editorJson(this.document));
			return;
		}
		// The undo is applied at once and announced after this transaction, so the doc already holds the ids again.
		this.owners = ownerOnlySuggestions(editorJson(this.document));
		for (const id of ids) {
			try {
				connection.sendStateless?.(suggestionRefusedMessage(id));
			} catch (error) {
				this.logger.error(`collab: suggestion.refused not sent (${error.name})`);
			}
		}
	}
}

/**
 * This function guards, from now on, the owner-only suggestions of a doc. The guard ends with the doc.
 *
 * @method guardOwnerOnly
 * @param {Y.Doc} document
 * @param {Object} [logger] console-like logger
 * @public
 */
function guardOwnerOnly(document, logger = console) {
	if (guarded.has(document)) {
		return;
	}
	guarded.add(document);
	new OwnerOnlyGuard({ document, logger }).start();
}

module.exports = { OwnerOnlyGuard, guardOwnerOnly, ownerOnlySuggestions, refusedIds };
