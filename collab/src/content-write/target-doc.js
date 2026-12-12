/**
 * The editor content a doc should hold after an API write (ADR D-041): the
 * written content alone (`replace`) or after the doc's own (`append`), with
 * block ids normalized as the editor does (contract §2.1): a block keeps its
 * id unless it has none or an earlier block has it. A replace gives a written
 * top-level block without an id the id of the doc's block at the same place
 * when both are of one type, so rewriting a doc keeps its blocks (and what
 * is anchored to them) where it can.
 */
const { Fragment } = require('@tiptap/pm/model');
const { EditorState } = require('@tiptap/pm/state');
const { BLOCK_ID_ATTRIBUTE, normalizeTransaction } = require('deltos');
const { editorSchema } = require('../intents/editor-schema');
const { WriteRefused } = require('./write-refused');

/**
 * This function tells whether a doc holds nothing yet: one empty paragraph,
 * as a new doc does.
 *
 * @method isBlank
 * @param {Node} doc
 * @returns {Boolean}
 * @private
 */
function isBlank(doc) {
	return doc.childCount === 1 && doc.firstChild.type.name === 'paragraph' && doc.firstChild.content.size === 0;
}

/**
 * @method keepBlockIds
 * @param {Node} current
 * @param {Node} written
 * @returns {Fragment} The written blocks, with the ids of the doc's blocks at the same places
 * @private
 */
function keepBlockIds(current, written) {
	const blocks = [];
	written.content.forEach((block, _offset, index) => {
		const before = index < current.childCount ? current.child(index) : null;
		const id = before?.type === block.type ? before.attrs[BLOCK_ID_ATTRIBUTE] : null;
		const keep = block.attrs[BLOCK_ID_ATTRIBUTE] == null && typeof id === 'string' && id !== '';
		blocks.push(keep ? block.type.create({ ...block.attrs, [BLOCK_ID_ATTRIBUTE]: id }, block.content, block.marks) : block);
	});
	return Fragment.from(blocks);
}

/**
 * @method targetDoc
 * @param {Node} current The doc's editor content now
 * @param {Node} written The written content (content-convert.js)
 * @param {String} mode `replace` or `append`
 * @returns {Node} Checked ProseMirror document
 * @throws {WriteRefused} `invalid_content` when the result does not fit the schema
 * @public
 */
function targetDoc(current, written, mode) {
	const schema = editorSchema();
	const content = mode === 'append' && !isBlank(current) ? current.content.append(written.content) : keepBlockIds(current, written);
	try {
		// An empty write leaves one empty paragraph, as the editor does.
		const doc = schema.topNodeType.createAndFill(null, content);
		if (doc === null) {
			throw new Error('content does not fit the document');
		}
		const tr = EditorState.create({ schema, doc }).tr;
		normalizeTransaction(tr);
		tr.doc.check();
		return tr.doc;
	} catch (error) {
		throw new WriteRefused('invalid_content', String(error.message).slice(0, 300));
	}
}

module.exports = { targetDoc };
