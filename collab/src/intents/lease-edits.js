/**
 * What one Yjs update does to a session's leases (contract §1.6), judged from
 * the doc's region state before and after it. Pure: lease-watcher reads the
 * doc and acts on the verdicts.
 *
 * - A restore that removes a leased block ends the lease (`restored`).
 * - Any update that leaves none of the leased blocks ends it (`deleted`).
 * - An update from a person's connection that changes the accepted view of a
 *   leased block counts one edit, once per update however many leased blocks
 *   it touches. Agent edits, server transactions and suggestion decisions
 *   (an update that removes a pending suggestion id) do not count.
 */
const { editorJson } = require('deltos');
const { PROPOSED_BLOCK } = require('./accepted-view');
const { blockIdOf, viewBlocks } = require('./block-view');
const { viewSuggestions } = require('./suggestion-view');
const { LEASE_END_REASONS } = require('./lease-book');

/**
 * This function reads what lease judging needs from a doc.
 *
 * @method regionState
 * @param {Y.Doc} ydoc
 * @returns {{hashes: Map<String, String>, present: Set<String>, suggestionIds: Set<String>}} The accepted-view hash
 *   of every accepted block, every block id in the doc (proposed blocks and their children too) and the pending
 *   suggestion ids
 * @public
 */
function regionState(ydoc) {
	const doc = editorJson(ydoc);
	const present = new Set();
	for (const top of doc.content || []) {
		const nodes = top.type === PROPOSED_BLOCK ? [top, ...(top.content || [])] : [top];
		nodes.map(blockIdOf).filter((id) => id !== null).forEach((id) => present.add(id));
	}
	return {
		hashes: new Map(viewBlocks(doc).map((block) => [block.blockId, block.hash])),
		present,
		suggestionIds: new Set(viewSuggestions(doc).map((suggestion) => suggestion.id))
	};
}

/**
 * This function judges one update for a list of leases.
 *
 * @method judgeUpdate
 * @param {Object} options
 * @param {Array<{blockIds: Array<String>}>} options.leases
 * @param {Object} options.before regionState before the update
 * @param {Object} options.after regionState after the update
 * @param {Boolean} options.byPerson Whether a person's editor connection made the update
 * @param {Boolean} options.byRestore Whether a restore made the update
 * @returns {Array<{lease: Object, end: String|null, counted: Boolean}>} One verdict per lease that the update
 *   ends or counts an edit on
 * @public
 */
function judgeUpdate({ leases, before, after, byPerson, byRestore }) {
	const decided = [...before.suggestionIds].some((id) => !after.suggestionIds.has(id));
	const verdicts = [];
	for (const lease of leases) {
		const removed = lease.blockIds.filter((id) => before.present.has(id) && !after.present.has(id));
		if (byRestore && removed.length > 0) {
			verdicts.push({ lease, end: LEASE_END_REASONS.restored, counted: false });
		} else if (lease.blockIds.every((id) => !after.present.has(id))) {
			verdicts.push({ lease, end: LEASE_END_REASONS.deleted, counted: false });
		} else if (byPerson && !decided && lease.blockIds.some((id) => before.hashes.get(id) !== after.hashes.get(id))) {
			verdicts.push({ lease, end: null, counted: true });
		}
	}
	return verdicts;
}

module.exports = { regionState, judgeUpdate };
