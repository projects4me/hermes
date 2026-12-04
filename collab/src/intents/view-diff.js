/**
 * The difference between two views of a doc (doc-view.js) as the lists of a
 * `changes` message (contract §1.7). Applying the lists in order to the
 * earlier view gives the later one:
 *
 * - `blocks`: first a `delete` for every block that is gone, then an `upsert`
 *   for every block that is new, whose entry changed (accepted view, type,
 *   text or parent) or that moved, in the later document order. `after` is the
 *   id of the block before it in the later view (null at the start), which is
 *   either a block that kept its place or one upserted earlier in the list.
 *   A block moved only when it left the longest run of blocks that kept their
 *   relative order, so a block inserted or removed above another does not
 *   make that one move.
 * - `suggestions` (by `id`) and `notes` (by `id`): a `delete` for each one that
 *   is gone, then an `upsert` for each new or changed one.
 */
const { canonicalJson } = require('./canonical-json');

/**
 * This function returns the positions (in `values`) of a longest strictly
 * increasing subsequence of `values`, in O(n log n).
 *
 * @method longestIncreasing
 * @param {Array<Number>} values
 * @returns {Set<Number>}
 * @private
 */
function longestIncreasing(values) {
	const tails = [];
	const previous = new Array(values.length).fill(-1);
	values.forEach((value, index) => {
		let low = 0;
		let high = tails.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (values[tails[middle]] < value) {
				low = middle + 1;
			} else {
				high = middle;
			}
		}
		previous[index] = low > 0 ? tails[low - 1] : -1;
		tails[low] = index;
	});
	const kept = new Set();
	for (let index = tails.length > 0 ? tails[tails.length - 1] : -1; index !== -1; index = previous[index]) {
		kept.add(index);
	}
	return kept;
}

/**
 * This function returns the block changes between two views.
 *
 * @method diffBlocks
 * @param {Array<Object>} before
 * @param {Array<Object>} after
 * @returns {Array<Object>}
 * @private
 */
function diffBlocks(before, after) {
	const oldIndex = new Map(before.map((block, index) => [block.blockId, index]));
	const newIds = new Set(after.map((block) => block.blockId));
	const changes = before
		.filter((block) => !newIds.has(block.blockId))
		.map((block) => ({ op: 'delete', blockId: block.blockId }));

	const common = after.filter((block) => oldIndex.has(block.blockId));
	const kept = longestIncreasing(common.map((block) => oldIndex.get(block.blockId)));
	const stayed = new Set(common.filter((_block, index) => kept.has(index)).map((block) => block.blockId));

	after.forEach((block, index) => {
		const old = oldIndex.has(block.blockId) ? before[oldIndex.get(block.blockId)] : null;
		if (old && stayed.has(block.blockId) && canonicalJson(old) === canonicalJson(block)) {
			return;
		}
		changes.push({ ...block, op: 'upsert', after: index > 0 ? after[index - 1].blockId : null });
	});
	return changes;
}

/**
 * This function returns the changes between two lists of entries keyed by
 * `id` (suggestions, notes).
 *
 * @method diffById
 * @param {Array<Object>} before
 * @param {Array<Object>} after
 * @returns {Array<Object>}
 * @private
 */
function diffById(before, after) {
	const oldById = new Map(before.map((entry) => [entry.id, entry]));
	const newIds = new Set(after.map((entry) => entry.id));
	const changes = before
		.filter((entry) => !newIds.has(entry.id))
		.map((entry) => ({ op: 'delete', id: entry.id }));
	for (const entry of after) {
		const old = oldById.get(entry.id);
		if (!old || canonicalJson(old) !== canonicalJson(entry)) {
			changes.push({ ...entry, op: 'upsert' });
		}
	}
	return changes;
}

/**
 * This function returns the changes from one view of a doc to a later one.
 *
 * @method diffViews
 * @param {{blocks: Array<Object>, suggestions: Array<Object>, notes: Array<Object>}} before
 * @param {{blocks: Array<Object>, suggestions: Array<Object>, notes: Array<Object>}} after
 * @returns {{blocks: Array<Object>, suggestions: Array<Object>, notes: Array<Object>}}
 * @public
 */
function diffViews(before, after) {
	return {
		blocks: diffBlocks(before.blocks, after.blocks),
		suggestions: diffById(before.suggestions, after.suggestions),
		notes: diffById(before.notes, after.notes)
	};
}

/**
 * This function tells whether a diff has no changes.
 *
 * @method isEmptyDiff
 * @param {{blocks: Array<Object>, suggestions: Array<Object>, notes: Array<Object>}} diff
 * @returns {Boolean}
 * @public
 */
function isEmptyDiff(diff) {
	return diff.blocks.length === 0 && diff.suggestions.length === 0 && diff.notes.length === 0;
}

module.exports = { diffViews, isEmptyDiff };
