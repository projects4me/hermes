/**
 * Decisions on a session's suggestions, read from the doc (contract §2.3 "How
 * the server learns the decision"). Looks at one update: every suggestion id
 * of the session that was in the doc before and is gone after is judged by
 * its parts.
 *
 * - The insert part (text marked `suggestionInsert`, proposed blocks of op
 *   `insert`) is kept when any of its content is still in the doc as ordinary
 *   content, removed otherwise.
 * - The delete part (text marked `suggestionDelete`, proposed blocks of op
 *   `delete`) is removed when none of its content is still in the doc, kept
 *   otherwise.
 * - `accepted` when the insert part (if any) is kept and the delete part (if
 *   any) is removed; `rejected` otherwise.
 *
 * Text is matched inside the top-level block it was in (by block id); it is
 * ordinary when it carries no suggestion mark. Proposed blocks are matched by
 * the block ids of their children, outside any proposed block.
 */
const { PROPOSED_BLOCK, SUGGESTION_DELETE, SUGGESTION_INSERT } = require('./accepted-view');
const { blockIdOf } = require('./block-view');

const NO_BLOCK = '';

/**
 * @method emptyParts
 * @returns {Object} `insertTexts`, `deleteTexts` (`{blockId, text}`), `insertBlocks`, `deleteBlocks` (block ids)
 * @private
 */
function emptyParts() {
	return { insertTexts: [], deleteTexts: [], insertBlocks: [], deleteBlocks: [] };
}

/**
 * This function collects the marked text of a node into the parts of the
 * session's suggestions.
 *
 * @method collectText
 * @param {Object} node
 * @param {String} blockId The top-level block the node is in
 * @param {String} requestId
 * @param {Map<String, Object>} owned
 * @private
 */
function collectText(node, blockId, requestId, owned) {
	for (const mark of node.marks || []) {
		const isInsert = mark.type === SUGGESTION_INSERT;
		const attrs = mark.attrs || {};
		if ((isInsert || mark.type === SUGGESTION_DELETE) && attrs.requestId === requestId && typeof attrs.id === 'string') {
			const parts = owned.get(attrs.id) ?? emptyParts();
			parts[isInsert ? 'insertTexts' : 'deleteTexts'].push({ blockId, text: node.text ?? '' });
			owned.set(attrs.id, parts);
		}
	}
	(node.content || []).forEach((child) => collectText(child, blockId, requestId, owned));
}

/**
 * This function returns the parts of the suggestions of one request in a doc.
 *
 * @method ownedSuggestions
 * @param {Object} doc ProseMirror JSON of the doc
 * @param {String} requestId
 * @returns {Map<String, Object>} Suggestion id → parts
 * @public
 */
function ownedSuggestions(doc, requestId) {
	const owned = new Map();
	for (const top of doc.content || []) {
		if (top.type !== PROPOSED_BLOCK) {
			collectText(top, blockIdOf(top) ?? NO_BLOCK, requestId, owned);
			continue;
		}
		const attrs = top.attrs || {};
		if (attrs.requestId !== requestId || typeof attrs.id !== 'string') {
			continue;
		}
		const parts = owned.get(attrs.id) ?? emptyParts();
		const ids = (top.content || []).map(blockIdOf).filter((id) => id !== null);
		parts[attrs.op === 'delete' ? 'deleteBlocks' : 'insertBlocks'].push(...ids);
		owned.set(attrs.id, parts);
	}
	return owned;
}

/**
 * This function returns the ordinary content of a doc: the unmarked text of
 * each top-level block, and the ids of the blocks outside any proposed block.
 *
 * @method ordinaryContent
 * @param {Object} doc ProseMirror JSON of the doc
 * @returns {{texts: Map<String, String>, blockIds: Set<String>}}
 * @private
 */
function ordinaryContent(doc) {
	const texts = new Map();
	const blockIds = new Set();
	const gather = (node, key) => {
		const marked = (node.marks || []).some((mark) => mark.type === SUGGESTION_INSERT || mark.type === SUGGESTION_DELETE);
		if (node.type === 'text' && !marked) {
			texts.set(key, (texts.get(key) ?? '') + node.text);
		}
		(node.content || []).forEach((child) => gather(child, key));
	};
	for (const top of doc.content || []) {
		if (top.type === PROPOSED_BLOCK) {
			continue;
		}
		const blockId = blockIdOf(top);
		if (blockId !== null) {
			blockIds.add(blockId);
		}
		gather(top, blockId ?? NO_BLOCK);
	}
	return { texts, blockIds };
}

/**
 * @method textRemains
 * @param {{blockId: String, text: String}} part
 * @param {{texts: Map<String, String>}} ordinary
 * @returns {Boolean}
 * @private
 */
function textRemains({ blockId, text }, { texts }) {
	if (text === '') {
		return false;
	}
	if (blockId === NO_BLOCK) {
		return [...texts.values()].some((content) => content.includes(text));
	}
	return (texts.get(blockId) ?? '').includes(text);
}

/**
 * This function judges one suggestion that left the doc.
 *
 * @method judge
 * @param {Object} parts From ownedSuggestions
 * @param {Object} ordinary From ordinaryContent
 * @returns {String} `accepted` or `rejected`
 * @private
 */
function judge(parts, ordinary) {
	const remains = (part) => textRemains(part, ordinary);
	const blockRemains = (blockId) => ordinary.blockIds.has(blockId);
	const hasInsert = parts.insertTexts.length > 0 || parts.insertBlocks.length > 0;
	const hasDelete = parts.deleteTexts.length > 0 || parts.deleteBlocks.length > 0;
	const insertKept = !hasInsert || parts.insertTexts.some(remains) || parts.insertBlocks.some(blockRemains);
	const deleteRemoved = !hasDelete || !(parts.deleteTexts.some(remains) || parts.deleteBlocks.some(blockRemains));
	return insertKept && deleteRemoved ? 'accepted' : 'rejected';
}

/**
 * This function returns the decisions an update made: the session's
 * suggestions that were in the doc and are gone.
 *
 * @method decisionsBetween
 * @param {Map<String, Object>} before ownedSuggestions of the doc before the update
 * @param {Map<String, Object>} now ownedSuggestions of the doc after the update
 * @param {Object} after ProseMirror JSON of the doc after the update
 * @returns {Array<{id: String, state: String}>}
 * @public
 */
function decisionsBetween(before, now, after) {
	if (before.size === 0) {
		return [];
	}
	const gone = [...before.keys()].filter((id) => !now.has(id));
	if (gone.length === 0) {
		return [];
	}
	const ordinary = ordinaryContent(after);
	return gone.map((id) => ({ id, state: judge(before.get(id), ordinary) }));
}

module.exports = { decisionsBetween, ownedSuggestions };
