/**
 * The `blocks` of an agent's view of a doc (contract §1.4, §1.7): the accepted
 * blocks in document order, each with its read-set hash and plain text. See
 * doc-view.js for which blocks are listed.
 */
const crypto = require('crypto');
const { getSchema } = require('@tiptap/core');
const { editorExtensions } = require('deltos');
const { canonicalJson } = require('./canonical-json');
const { PROPOSED_BLOCK, acceptedNode, withoutBlockIds } = require('./accepted-view');

const BLOCK_SEPARATOR = '\n';
let schema = null;

/**
 * This function returns the Deltos editor schema, built on first use.
 *
 * @method editorSchema
 * @returns {Object} ProseMirror schema
 * @private
 */
function editorSchema() {
	if (schema === null) {
		schema = getSchema(editorExtensions());
	}
	return schema;
}

/**
 * This function returns the text of a leaf node in the plain text: a hard
 * break is a line break (one position, as in the document), other leaves add
 * nothing.
 *
 * @method leafText
 * @param {Object} node ProseMirror node
 * @returns {String}
 * @private
 */
function leafText(node) {
	return node.type.name === 'hardBreak' ? '\n' : '';
}

/**
 * This function returns the plain text of an accepted-view block: its
 * textblocks separated by `\n`, the base of `replaceText` and `quote` offsets.
 *
 * @method plainText
 * @param {Object} node Accepted-view ProseMirror JSON
 * @returns {String}
 * @public
 */
function plainText(node) {
	const pmNode = editorSchema().nodeFromJSON(node);
	return pmNode.textBetween(0, pmNode.content.size, BLOCK_SEPARATOR, leafText);
}

/**
 * This function returns the read-set hash of an accepted-view block (§1.4):
 * SHA-256, hex lower case, of its canonical JSON without block ids.
 *
 * @method blockHash
 * @param {Object} node Accepted-view ProseMirror JSON
 * @returns {String}
 * @public
 */
function blockHash(node) {
	return crypto.createHash('sha256').update(canonicalJson(withoutBlockIds(node))).digest('hex');
}


/**
 * This function returns the block id of a node, or null.
 *
 * @method blockIdOf
 * @param {Object} node
 * @returns {String|null}
 * @private
 */
function blockIdOf(node) {
	const blockId = (node.attrs || {}).blockId;
	return typeof blockId === 'string' && blockId !== '' ? blockId : null;
}

/**
 * This function returns the view entry of one block.
 *
 * @method viewBlock
 * @param {Object} raw The block's ProseMirror JSON from the doc
 * @param {String|null} parentId
 * @returns {Object}
 * @private
 */
function viewBlock(raw, parentId) {
	const node = acceptedNode(raw);
	return { blockId: blockIdOf(raw), hash: blockHash(node), type: raw.type, text: plainText(node), node, parentId };
}

/**
 * This function returns the accepted blocks of a doc in document order.
 *
 * @method viewBlocks
 * @param {Object} doc ProseMirror JSON of the doc
 * @returns {Array<Object>}
 * @private
 */
function viewBlocks(doc) {
	const candidates = [];
	for (const top of doc.content || []) {
		if (top.type !== PROPOSED_BLOCK) {
			candidates.push([top, null]);
		} else if ((top.attrs || {}).op === 'delete') {
			(top.content || []).forEach((child) => candidates.push([child, blockIdOf(top)]));
		}
	}
	const seen = new Set();
	const blocks = [];
	for (const [raw, parentId] of candidates) {
		const blockId = blockIdOf(raw);
		if (blockId === null || seen.has(blockId)) {
			continue;
		}
		seen.add(blockId);
		blocks.push(viewBlock(raw, parentId));
	}
	return blocks;
}


module.exports = { blockHash, blockIdOf, plainText, viewBlocks };
