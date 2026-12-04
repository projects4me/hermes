/**
 * The `suggestions` of an agent's view of a doc (contract §1.7): the pending
 * suggestions, one per suggestion id.
 */
const { PROPOSED_BLOCK, SUGGESTION_DELETE, SUGGESTION_INSERT } = require('./accepted-view');
const { blockIdOf } = require('./block-view');

const KIND_INSERT = 'insert';
const KIND_DELETE = 'delete';

/**
 * This function records one occurrence of a suggestion (a mark or a proposed
 * block) in the map of pending suggestions.
 *
 * @method recordSuggestion
 * @param {Map<String, Object>} found
 * @param {Object} attrs The suggestion attributes (§2.2)
 * @param {String} kind `proposedBlock`, `insert` or `delete`
 * @param {String|null} blockId The block it is in (a proposed block: its own id)
 * @param {Boolean} streaming
 * @private
 */
function recordSuggestion(found, attrs, kind, blockId, streaming) {
	const id = (attrs || {}).id;
	if (typeof id !== 'string' || id === '') {
		return;
	}
	if (!found.has(id)) {
		found.set(id, {
			id,
			kinds: new Set(),
			blockIds: [],
			source: attrs.source ?? null,
			authorId: attrs.authorId ?? null,
			requestId: attrs.requestId ?? null,
			streaming: false
		});
	}
	const entry = found.get(id);
	entry.kinds.add(kind);
	entry.streaming = entry.streaming || streaming;
	if (blockId !== null && !entry.blockIds.includes(blockId)) {
		entry.blockIds.push(blockId);
	}
}

/**
 * This function finds the suggestions inside a list of nodes.
 *
 * @method collectSuggestions
 * @param {Array<Object>} nodes
 * @param {String|null} blockId The top-level block the nodes are in
 * @param {Map<String, Object>} found
 * @private
 */
function collectSuggestions(nodes, blockId, found) {
	for (const node of nodes || []) {
		if (node.type === PROPOSED_BLOCK) {
			const attrs = node.attrs || {};
			recordSuggestion(found, attrs, PROPOSED_BLOCK, blockIdOf(node), attrs.streaming === true);
			continue;
		}
		for (const mark of node.marks || []) {
			if (mark.type === SUGGESTION_INSERT || mark.type === SUGGESTION_DELETE) {
				recordSuggestion(found, mark.attrs, mark.type === SUGGESTION_INSERT ? KIND_INSERT : KIND_DELETE, blockId, false);
			}
		}
		collectSuggestions(node.content, blockId, found);
	}
}

/**
 * This function returns the kind of a suggestion from the kinds of its
 * parts. One id can span several parts (a replaced range is a delete and an
 * insert, §1.5 `replaceText`); a proposed block wins, then an insert.
 *
 * @method suggestionKind
 * @param {Set<String>} kinds
 * @returns {String}
 * @private
 */
function suggestionKind(kinds) {
	return [PROPOSED_BLOCK, KIND_INSERT, KIND_DELETE].find((kind) => kinds.has(kind));
}

/**
 * This function returns the pending suggestions of a doc, in the document
 * order of their first part.
 *
 * @method viewSuggestions
 * @param {Object} doc ProseMirror JSON of the doc
 * @returns {Array<Object>}
 * @private
 */
function viewSuggestions(doc) {
	const found = new Map();
	for (const top of doc.content || []) {
		collectSuggestions([top], top.type === PROPOSED_BLOCK ? null : blockIdOf(top), found);
	}
	return [...found.values()].map(({ kinds, ...entry }) => ({
		id: entry.id,
		kind: suggestionKind(kinds),
		blockIds: entry.blockIds,
		source: entry.source,
		authorId: entry.authorId,
		requestId: entry.requestId,
		streaming: entry.streaming
	}));
}

module.exports = { KIND_DELETE, KIND_INSERT, viewSuggestions };
