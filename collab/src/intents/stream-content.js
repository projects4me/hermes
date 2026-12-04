/**
 * The doc edits of a stream (contract §1.5 `stream`): replace the content of
 * a stream's proposed block, finish it (`streaming: false`), or remove it.
 * Each is one Yjs transaction with the session's origin; none is a decision
 * on the suggestion (§2.3).
 */
const { Transform } = require('@tiptap/pm/transform');
const { BLOCK_ID_ATTRIBUTE, normalizeTransaction } = require('deltos');
const { PROPOSED_BLOCK } = require('./accepted-view');
const { readEditorDoc, writeEditorDoc } = require('./agent-write');

/**
 * This function returns the content a stream's proposed block holds before
 * the agent sent any: one empty paragraph (a proposed block holds `block+`).
 *
 * @method emptyStreamContent
 * @param {Object} schema ProseMirror schema
 * @returns {Array<Node>}
 * @public
 */
function emptyStreamContent(schema) {
	return [schema.nodes.paragraph.create()];
}

/**
 * @method findProposedBlock
 * @param {Node} doc ProseMirror doc
 * @param {String} blockId
 * @returns {{node: Node, pos: Number}|null} The top-level proposed block with the id
 * @private
 */
function findProposedBlock(doc, blockId) {
	let found = null;
	doc.forEach((node, pos) => {
		if (found === null && node.type.name === PROPOSED_BLOCK && node.attrs[BLOCK_ID_ATTRIBUTE] === blockId) {
			found = { node, pos };
		}
	});
	return found;
}

/**
 * This function replaces the whole content of a stream's proposed block.
 *
 * @method writeStreamContent
 * @param {Y.Doc} document
 * @param {Object} options
 * @param {String} options.blockId The proposed block
 * @param {Array<Node>|null} options.nodes The new content, null to keep the current one
 * @param {Boolean} options.streaming The block's `streaming` after the write
 * @param {String} options.origin `agent:<sessionId>`
 * @returns {Boolean} False when the block is no longer in the doc (nothing is written)
 * @public
 */
function writeStreamContent(document, { blockId, nodes, streaming, origin }) {
	const doc = readEditorDoc(document);
	const found = findProposedBlock(doc, blockId);
	if (found === null) {
		return false;
	}
	const tr = new Transform(doc);
	if (nodes !== null) {
		tr.replaceWith(found.pos + 1, found.pos + found.node.nodeSize - 1, nodes);
	}
	if (found.node.attrs.streaming !== streaming) {
		tr.setNodeMarkup(found.pos, undefined, { ...found.node.attrs, streaming });
	}
	normalizeTransaction(tr);
	writeEditorDoc(document, tr.doc, origin);
	return true;
}

/**
 * This function removes a stream's proposed block, when it is still there.
 *
 * @method removeStreamBlock
 * @param {Y.Doc} document
 * @param {String} blockId
 * @param {String} origin `agent:<sessionId>`
 * @returns {Boolean} Whether the block was there
 * @public
 */
function removeStreamBlock(document, blockId, origin) {
	const doc = readEditorDoc(document);
	const found = findProposedBlock(doc, blockId);
	if (found === null) {
		return false;
	}
	const tr = new Transform(doc).delete(found.pos, found.pos + found.node.nodeSize);
	writeEditorDoc(document, tr.doc, origin);
	return true;
}

module.exports = { emptyStreamContent, writeStreamContent, removeStreamBlock };
