/**
 * Tells an implicit accept from an explicit one (contract §2.3 "Implicit
 * accept"). The editor accepts a suggestion a person starts editing in a
 * transaction of its own and applies the edit in the next one, so an accept
 * looks the same either way. What tells them apart is that next update from
 * the same connection: when it changes a top-level block the accepted content
 * is in, the accept was implicit (`edited`).
 */
const { blockIdOf } = require('./block-view');

/**
 * This function returns the ids of the top-level blocks an accepted suggestion
 * left its content in: the blocks of its inserted text and the children of
 * its unwrapped proposed blocks.
 *
 * @method acceptedBlockIds
 * @param {Object} parts The suggestion's parts (suggestion-decisions ownedSuggestions)
 * @returns {Array<String>}
 * @public
 */
function acceptedBlockIds(parts) {
	const ids = [...parts.insertTexts.map(({ blockId }) => blockId), ...parts.insertBlocks].filter((id) => id !== '');
	return [...new Set(ids)];
}

/**
 * This function takes the content of some top-level blocks of a doc.
 *
 * @method blockSnapshot
 * @param {Object} doc ProseMirror JSON of the doc
 * @param {Array<String>} blockIds
 * @returns {Map<String, String>} Block id → JSON of the block, for the ids found
 * @public
 */
function blockSnapshot(doc, blockIds) {
	const wanted = new Set(blockIds);
	const snapshot = new Map();
	for (const top of doc.content || []) {
		const id = blockIdOf(top);
		if (id !== null && wanted.has(id)) {
			snapshot.set(id, JSON.stringify(top));
		}
	}
	return snapshot;
}

/**
 * This function tells whether any block of a snapshot changed or is gone in a doc.
 *
 * @method snapshotChanged
 * @param {Map<String, String>} snapshot From blockSnapshot
 * @param {Object} doc ProseMirror JSON of the doc now
 * @returns {Boolean}
 * @public
 */
function snapshotChanged(snapshot, doc) {
	const now = blockSnapshot(doc, [...snapshot.keys()]);
	return [...snapshot].some(([id, json]) => now.get(id) !== json);
}

module.exports = { acceptedBlockIds, blockSnapshot, snapshotChanged };
