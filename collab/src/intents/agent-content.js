/**
 * The content an agent sends (contract §1.5, step 5 of §1.4): a list of
 * ProseMirror JSON block nodes valid in the Deltos schema, with no block ids,
 * suggestion marks or proposed blocks, since the server assigns those.
 */
const { Fragment } = require('@tiptap/pm/model');
const { BLOCK_ID_ATTRIBUTE } = require('deltos');
const { IntentError } = require('./intent-messages');
const { editorSchema } = require('./editor-schema');
const { PROPOSED_BLOCK, SUGGESTION_DELETE, SUGGESTION_INSERT } = require('./accepted-view');

const SERVER_MARKS = new Set([SUGGESTION_INSERT, SUGGESTION_DELETE]);
const MAX_DEPTH = 100;

/**
 * This function returns what the server alone may write that a JSON node (or
 * a node inside it) carries, or null.
 *
 * @method serverOnlyPart
 * @param {*} node ProseMirror JSON
 * @param {Number} depth
 * @returns {String|null}
 * @private
 */
function serverOnlyPart(node, depth = 0) {
	if (depth > MAX_DEPTH) {
		return 'content nested too deep';
	}
	if (!node || typeof node !== 'object' || Array.isArray(node)) {
		return null;
	}
	if (node.type === PROPOSED_BLOCK) {
		return 'a proposed block';
	}
	const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs : {};
	if (attrs[BLOCK_ID_ATTRIBUTE] !== undefined && attrs[BLOCK_ID_ATTRIBUTE] !== null) {
		return 'a blockId attribute';
	}
	if (Array.isArray(node.marks) && node.marks.some((mark) => SERVER_MARKS.has(mark?.type))) {
		return 'a suggestion mark';
	}
	for (const child of Array.isArray(node.content) ? node.content : []) {
		const part = serverOnlyPart(child, depth + 1);
		if (part !== null) {
			return part;
		}
	}
	return null;
}

/**
 * This function turns the `content` of a change into ProseMirror nodes.
 *
 * @method parseAgentContent
 * @param {Array<Object>} content ProseMirror JSON block nodes (a non-empty list, checked by the caller)
 * @param {Number} change Index of the change, for `details`
 * @returns {Array<Node>}
 * @throws {IntentError} `invalid_content`, `details: {change, error}`
 * @public
 */
function parseAgentContent(content, change) {
	const invalid = (error) => new IntentError('invalid_content', 'Content is not valid in the editor schema', { change, error });
	const part = content.map((node) => serverOnlyPart(node)).find((found) => found !== null);
	if (part) {
		throw invalid(`content must not contain ${part}`);
	}
	const schema = editorSchema();
	let nodes;
	try {
		nodes = content.map((json) => schema.nodeFromJSON(json));
		nodes.forEach((node) => node.check());
	} catch (error) {
		throw invalid(String(error.message).slice(0, 300));
	}
	if (!schema.nodes[PROPOSED_BLOCK].validContent(Fragment.from(nodes))) {
		throw invalid('content must be a list of block nodes');
	}
	return nodes;
}

module.exports = { parseAgentContent };
