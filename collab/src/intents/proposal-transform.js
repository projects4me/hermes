/**
 * Turns the changes of a checked `propose` into suggestions on the doc
 * (contract §1.5, §2.3): suggestion marks for `replaceText`, proposed blocks
 * for whole blocks, one suggestion id per change. It builds the new
 * ProseMirror doc and changes nothing itself; agent-write applies it.
 */
const { Transform } = require('@tiptap/pm/transform');
const { BLOCK_ID_ATTRIBUTE, newBlockId, normalizeTransaction } = require('deltos');
const { PROPOSED_BLOCK, SUGGESTION_DELETE, SUGGESTION_INSERT } = require('./accepted-view');
const { OPS } = require('./propose-message');
const { locateBlocks, rangeOf } = require('./proposal-targets');

const HARD_BREAK = 'hardBreak';
const MAX_ID_ATTEMPTS = 100;

/**
 * This function returns the position inside a textblock of an offset into
 * its plain text (block-view `plainText`): text counts one character per
 * position, a hard break one, other leaves none.
 *
 * @method textPosition
 * @param {Node} textblock
 * @param {Number} offset
 * @returns {Number} Position relative to the start of the textblock's content
 * @private
 */
function textPosition(textblock, offset) {
	let chars = 0;
	let found = null;
	textblock.forEach((child, childOffset) => {
		if (found !== null) {
			return;
		}
		const length = child.isText ? child.text.length : child.type.name === HARD_BREAK ? 1 : 0;
		if (child.isText ? offset - chars <= length : offset === chars) {
			found = childOffset + (offset - chars);
			return;
		}
		chars += length;
	});
	return found ?? textblock.content.size;
}

/**
 * @method usedBlockIds
 * @param {Node} doc
 * @returns {Set<String>} Every block id in the doc
 * @private
 */
function usedBlockIds(doc) {
	const ids = new Set();
	doc.descendants((node) => {
		if (typeof node.attrs[BLOCK_ID_ATTRIBUTE] === 'string') {
			ids.add(node.attrs[BLOCK_ID_ATTRIBUTE]);
		}
		return true;
	});
	return ids;
}

/**
 * @method freshBlockId
 * @param {Set<String>} taken Block ids in use; the new id is added
 * @returns {String}
 * @private
 */
function freshBlockId(taken) {
	for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
		const id = newBlockId();
		if (!taken.has(id)) {
			taken.add(id);
			return id;
		}
	}
	throw new Error(`no unused block id after ${MAX_ID_ATTEMPTS} attempts`);
}

/**
 * This function applies one change to the transform.
 *
 * @method applyChange
 * @param {Transform} tr
 * @param {Object} change Parsed change; `nodes` holds its parsed content
 * @param {Object} attrs The change's suggestion attributes (§1.8)
 * @param {Function} proposedBlock function(op, nodes) → a new proposed block node
 * @param {Number} index Index of the change
 * @private
 */
function applyChange(tr, change, attrs, proposedBlock, index) {
	const schema = tr.doc.type.schema;
	const located = locateBlocks(tr.doc);
	if (change.op === OPS.insertBlocks) {
		const anchor = change.after === null ? null : located.get(change.after);
		tr.insert(anchor === null ? 0 : anchor.pos + anchor.node.nodeSize, proposedBlock('insert', change.nodes));
	} else if (change.op === OPS.replaceText) {
		const { node, pos } = located.get(change.blockId);
		const from = pos + 1 + textPosition(node, change.from);
		const to = pos + 1 + textPosition(node, change.to);
		const marks = tr.doc.resolve(from).marks();
		if (to > from) {
			tr.addMark(from, to, schema.marks[SUGGESTION_DELETE].create(attrs));
		}
		if (change.text !== '') {
			tr.insert(to, schema.text(change.text, [...marks, schema.marks[SUGGESTION_INSERT].create(attrs)]));
		}
	} else {
		const blocks = rangeOf(change.blockIds, located, index);
		const last = blocks[blocks.length - 1];
		const from = blocks[0].pos;
		const to = last.pos + last.node.nodeSize;
		const removed = proposedBlock('delete', tr.doc.slice(from, to).content);
		tr.replaceWith(from, to, change.op === OPS.deleteBlocks ? removed : [removed, proposedBlock('insert', change.nodes)]);
	}
}

/**
 * This function builds the doc with every change applied as a suggestion.
 * The content's blocks get new ids from the Deltos normalize step.
 *
 * @method transformProposal
 * @param {Node} doc ProseMirror doc, the current content
 * @param {Array<Object>} changes Parsed changes, each with `nodes` for its parsed content (`streaming: true` on an
 *   `insertBlocks` makes a streaming proposed block, for `stream.start`)
 * @param {Function} attributionOf function() → the attributes of a new suggestion, with a new id
 * @returns {{doc: Node, suggestionIds: Array<String>, blockIds: Array<String>}} The new doc, the suggestion id of
 *   each change in order, and the ids of the proposed blocks made, in order
 * @public
 */
function transformProposal(doc, changes, attributionOf) {
	const schema = doc.type.schema;
	const tr = new Transform(doc);
	const takenBlockIds = usedBlockIds(doc);
	const suggestionIds = [];
	const blockIds = [];
	changes.forEach((change, index) => {
		const attrs = attributionOf();
		suggestionIds.push(attrs.id);
		const proposedBlock = (op, nodes) => {
			const blockId = freshBlockId(takenBlockIds);
			blockIds.push(blockId);
			return schema.nodes[PROPOSED_BLOCK].create({ ...attrs, op, streaming: change.streaming === true, [BLOCK_ID_ATTRIBUTE]: blockId }, nodes);
		};
		applyChange(tr, change, attrs, proposedBlock, index);
	});
	normalizeTransaction(tr);
	tr.doc.check();
	return { doc: tr.doc, suggestionIds, blockIds };
}

module.exports = { transformProposal };
