/**
 * The accepted view of editor content (contract §1.4, §1.7): the content as it
 * would be if every pending suggestion were rejected. Rejecting removes
 * `suggestionInsert` text, keeps `suggestionDelete` text as plain text, drops a
 * `proposedBlock` with op `insert` and unwraps one with op `delete` (§2.3).
 * Works on ProseMirror JSON, as Deltos `editorJson` returns it.
 */
const { canonicalJson } = require('./canonical-json');

const SUGGESTION_INSERT = 'suggestionInsert';
const SUGGESTION_DELETE = 'suggestionDelete';
const PROPOSED_BLOCK = 'proposedBlock';
const BLOCK_ID = 'blockId';

/**
 * This function returns the marks of a text node without the suggestion
 * marks, sorted so that equal mark sets compare equal whatever order Yjs
 * stored them in.
 *
 * @method acceptedMarks
 * @param {Array<Object>} marks
 * @returns {Array<Object>}
 * @private
 */
function acceptedMarks(marks) {
	return (marks || [])
		.filter((mark) => mark.type !== SUGGESTION_DELETE)
		.map((mark) => ({ mark, key: canonicalJson(mark) }))
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
		.map(({ mark }) => mark);
}

/**
 * This function returns a text node of the accepted view, or null when the
 * text is a pending insert.
 *
 * @method acceptedText
 * @param {Object} node
 * @returns {Object|null}
 * @private
 */
function acceptedText(node) {
	if ((node.marks || []).some((mark) => mark.type === SUGGESTION_INSERT)) {
		return null;
	}
	const text = { type: 'text', text: node.text };
	const marks = acceptedMarks(node.marks);
	if (marks.length > 0) {
		text.marks = marks;
	}
	return text;
}

/**
 * This function appends a node to a content list, joining it to the previous
 * text node when both carry the same marks, so that removing a suggestion
 * leaves the same JSON as content that never had one.
 *
 * @method appendNode
 * @param {Array<Object>} content
 * @param {Object} node
 * @private
 */
function appendNode(content, node) {
	const previous = content[content.length - 1];
	if (node.type === 'text' && previous && previous.type === 'text'
		&& canonicalJson(previous.marks || []) === canonicalJson(node.marks || [])) {
		previous.text += node.text;
		return;
	}
	content.push(node);
}

/**
 * This function returns the accepted view of a list of nodes.
 *
 * @method acceptedContent
 * @param {Array<Object>} nodes
 * @returns {Array<Object>}
 * @public
 */
function acceptedContent(nodes) {
	const content = [];
	for (const node of nodes || []) {
		if (node.type === 'text') {
			const text = acceptedText(node);
			if (text && text.text !== '') {
				appendNode(content, text);
			}
		} else if (node.type === PROPOSED_BLOCK) {
			if ((node.attrs || {}).op === 'delete') {
				acceptedContent(node.content).forEach((child) => appendNode(content, child));
			}
		} else {
			appendNode(content, acceptedNode(node));
		}
	}
	return content;
}

/**
 * This function returns the accepted view of one node that is not a proposed
 * block. The input is left unchanged.
 *
 * @method acceptedNode
 * @param {Object} node
 * @returns {Object}
 * @public
 */
function acceptedNode(node) {
	const accepted = { type: node.type };
	if (node.attrs && Object.keys(node.attrs).length > 0) {
		accepted.attrs = { ...node.attrs };
	}
	if (node.marks && node.marks.length > 0) {
		accepted.marks = acceptedMarks(node.marks);
	}
	const content = acceptedContent(node.content);
	if (content.length > 0) {
		accepted.content = content;
	}
	return accepted;
}

/**
 * This function returns a copy of a node without the `blockId` attribute on
 * it and on its descendants, the form that is hashed (§1.4). An `attrs`
 * object left empty is removed, so a node with ids and one without compare
 * equal.
 *
 * @method withoutBlockIds
 * @param {Object} node
 * @returns {Object}
 * @public
 */
function withoutBlockIds(node) {
	const copy = { ...node };
	if (node.attrs) {
		const { [BLOCK_ID]: _blockId, ...attrs } = node.attrs;
		if (Object.keys(attrs).length > 0) {
			copy.attrs = attrs;
		} else {
			delete copy.attrs;
		}
	}
	if (node.content) {
		copy.content = node.content.map(withoutBlockIds);
	}
	return copy;
}

module.exports = { PROPOSED_BLOCK, SUGGESTION_DELETE, SUGGESTION_INSERT, acceptedContent, acceptedNode, withoutBlockIds };
