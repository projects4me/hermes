/**
 * The agent's view of a doc (contract §1.4, §1.7): its blocks in document
 * order, each as its accepted view with the hash an agent quotes in a read
 * set, and the pending suggestions listed apart.
 *
 * - A block is a top-level node of the editor fragment, or a direct child of a
 *   proposed block (`parentId` = the proposed block's id). The proposed block
 *   itself is a suggestion, not a block.
 * - The accepted view drops text marked `suggestionInsert` and keeps text
 *   marked `suggestionDelete`, without either mark.
 */
const { createHash } = require('node:crypto');
const { BLOCK_ID_ATTRIBUTE, editorJson } = require('deltos');

const PROPOSED_BLOCK = 'proposedBlock';
const SUGGESTION_MARKS = Object.freeze({ suggestionInsert: 'insert', suggestionDelete: 'delete' });

/**
 * This function returns the agent's view of a doc.
 *
 * @method docView
 * @param {Y.Doc} ydoc
 * @returns {{blocks: Array<Object>, suggestions: Array<Object>, notes: Array<Object>}}
 * @public
 */
function docView(ydoc) {
	const blocks = [];
	const suggestions = new Map();
	for (const node of editorJson(ydoc).content) {
		if (node.type === PROPOSED_BLOCK) {
			const childIds = [];
			for (const child of node.content ?? []) {
				const block = blockOf(child, node.attrs?.[BLOCK_ID_ATTRIBUTE] ?? null, suggestions);
				if (block) {
					blocks.push(block);
					childIds.push(block.blockId);
				}
			}
			addProposedBlock(suggestions, node, childIds);
			continue;
		}
		const block = blockOf(node, null, suggestions);
		if (block) {
			blocks.push(block);
		}
	}
	// Notes are not part of the doc yet; they come with the note message.
	return { blocks, suggestions: [...suggestions.values()], notes: [] };
}

/**
 * This function returns one block of the view and records the suggestion
 * marks in it. A node without a block id cannot be targeted and is left out.
 *
 * @method blockOf
 * @param {Object} node ProseMirror JSON
 * @param {String|null} parentId
 * @param {Map} suggestions
 * @returns {Object|null}
 * @private
 */
function blockOf(node, parentId, suggestions) {
	const blockId = node.attrs?.[BLOCK_ID_ATTRIBUTE];
	if (typeof blockId !== 'string' || blockId === '') {
		return null;
	}
	collectMarks(node, blockId, suggestions);
	const accepted = acceptedView(node);
	return { blockId, hash: blockHash(accepted), type: node.type, text: plainText(accepted), node: accepted, parentId };
}

/**
 * This function returns a node's accepted view without block ids: the JSON
 * that is hashed (§1.4).
 *
 * @method acceptedView
 * @param {Object} node ProseMirror JSON
 * @returns {Object}
 * @public
 */
function acceptedView(node) {
	const view = { type: node.type };
	const attrs = { ...(node.attrs ?? {}) };
	delete attrs[BLOCK_ID_ATTRIBUTE];
	if (Object.keys(attrs).length > 0) {
		view.attrs = attrs;
	}
	if (node.type === 'text') {
		view.text = node.text;
		const marks = (node.marks ?? []).filter((mark) => !(mark.type in SUGGESTION_MARKS));
		if (marks.length > 0) {
			view.marks = marks;
		}
		return view;
	}
	const content = mergeText((node.content ?? [])
		.filter((child) => !isMarked(child, 'suggestionInsert'))
		.map(acceptedView));
	if (content.length > 0) {
		view.content = content;
	}
	return view;
}

/**
 * This function returns the hash of an accepted view: SHA-256 of its JSON
 * with sorted keys and no whitespace, hex lower case (§1.4).
 *
 * @method blockHash
 * @param {Object} view From acceptedView()
 * @returns {String}
 * @public
 */
function blockHash(view) {
	return createHash('sha256').update(canonicalJson(view)).digest('hex');
}

/**
 * @method canonicalJson
 * @param {*} value
 * @returns {String} JSON with object keys sorted
 * @private
 */
function canonicalJson(value) {
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(',')}]`;
	}
	if (value !== null && typeof value === 'object') {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
	}
	return JSON.stringify(value);
}

/**
 * This function returns the plain text of a view: inline content joined,
 * block children separated by `\n`, a hard break as `\n`.
 *
 * @method plainText
 * @param {Object} node
 * @returns {String}
 * @private
 */
function plainText(node) {
	if (node.type === 'text') {
		return node.text;
	}
	if (node.type === 'hardBreak') {
		return '\n';
	}
	const children = node.content ?? [];
	const inline = children.some((child) => child.type === 'text' || child.type === 'hardBreak');
	return children.map(plainText).join(inline ? '' : '\n');
}

/**
 * This function joins neighbouring text nodes with the same marks, as
 * ProseMirror holds them, so a rejected deletion hashes like plain text.
 *
 * @method mergeText
 * @param {Array<Object>} nodes
 * @returns {Array<Object>}
 * @private
 */
function mergeText(nodes) {
	const merged = [];
	for (const node of nodes) {
		const last = merged[merged.length - 1];
		if (node.type === 'text' && last?.type === 'text' && canonicalJson(last.marks ?? []) === canonicalJson(node.marks ?? [])) {
			merged[merged.length - 1] = { ...last, text: last.text + node.text };
		} else {
			merged.push(node);
		}
	}
	return merged;
}

/**
 * @method isMarked
 * @param {Object} node
 * @param {String} markType
 * @returns {Boolean}
 * @private
 */
function isMarked(node, markType) {
	return node.type === 'text' && (node.marks ?? []).some((mark) => mark.type === markType);
}

/**
 * This function records the suggestion marks found in a block.
 *
 * @method collectMarks
 * @param {Object} node
 * @param {String} blockId
 * @param {Map} suggestions By suggestion id
 * @private
 */
function collectMarks(node, blockId, suggestions) {
	for (const mark of node.marks ?? []) {
		const kind = SUGGESTION_MARKS[mark.type];
		const id = mark.attrs?.id;
		if (kind === undefined || typeof id !== 'string' || id === '') {
			continue;
		}
		const suggestion = suggestions.get(id) ?? { ...suggestionOf(id, kind, mark.attrs), blockIds: [] };
		if (!suggestion.blockIds.includes(blockId)) {
			suggestion.blockIds.push(blockId);
		}
		suggestions.set(id, suggestion);
	}
	for (const child of node.content ?? []) {
		collectMarks(child, blockId, suggestions);
	}
}

/**
 * @method addProposedBlock
 * @param {Map} suggestions
 * @param {Object} node The proposed block
 * @param {Array<String>} childIds Its blocks
 * @private
 */
function addProposedBlock(suggestions, node, childIds) {
	const attrs = node.attrs ?? {};
	const id = typeof attrs.id === 'string' && attrs.id !== '' ? attrs.id : attrs[BLOCK_ID_ATTRIBUTE];
	if (typeof id !== 'string' || id === '') {
		return;
	}
	suggestions.set(id, { ...suggestionOf(id, 'proposedBlock', attrs, attrs.streaming === true), blockIds: childIds });
}

/**
 * @method suggestionOf
 * @param {String} id
 * @param {String} kind `proposedBlock`, `insert` or `delete`
 * @param {Object} attrs Suggestion attributes
 * @param {Boolean} [streaming]
 * @returns {Object}
 * @private
 */
function suggestionOf(id, kind, attrs, streaming = false) {
	return {
		id,
		kind,
		source: attrs.source ?? null,
		authorId: attrs.authorId ?? null,
		requestId: attrs.requestId ?? null,
		streaming
	};
}

module.exports = { docView, acceptedView, blockHash };
