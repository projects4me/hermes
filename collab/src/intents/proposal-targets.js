/**
 * Where the blocks a `propose` targets sit in the doc (contract §1.5), and
 * the checks that need the doc: offsets inside the block's text and blocks
 * that are consecutive (step 4 of §1.4), and targets inside a pending
 * suggestion (`conflict`, step 6).
 */
const { BLOCK_ID_ATTRIBUTE } = require('deltos');
const { IntentError } = require('./intent-messages');
const { PROPOSED_BLOCK, SUGGESTION_DELETE, SUGGESTION_INSERT } = require('./accepted-view');
const { OPS } = require('./propose-message');

/**
 * This function finds the addressable blocks of a doc: the top-level blocks
 * and the children of proposed blocks, by block id, first occurrence only
 * (as the doc view lists them).
 *
 * @method locateBlocks
 * @param {Node} doc ProseMirror doc
 * @returns {Map<String, {node: Node, pos: Number, index: Number, parent: Node|null}>} `pos` is the position
 *   before the block, `index` its index in its parent
 * @public
 */
function locateBlocks(doc) {
	const located = new Map();
	const add = (node, pos, index, parent) => {
		const blockId = node.attrs[BLOCK_ID_ATTRIBUTE];
		if (typeof blockId === 'string' && blockId !== '' && !located.has(blockId)) {
			located.set(blockId, { node, pos, index, parent });
		}
	};
	doc.forEach((node, offset, index) => {
		if (node.type.name === PROPOSED_BLOCK) {
			node.forEach((child, childOffset, childIndex) => add(child, offset + 1 + childOffset, childIndex, node));
		} else {
			add(node, offset, index, null);
		}
	});
	return located;
}

/**
 * This function returns the blocks of a `deleteBlocks` or `replaceBlocks`
 * change, checking that they are consecutive siblings listed in order.
 *
 * @method rangeOf
 * @param {Array<String>} blockIds
 * @param {Map<String, Object>} located From locateBlocks
 * @param {Number} index Index of the change
 * @returns {Array<Object>} The located blocks
 * @throws {IntentError} `bad_message`
 * @public
 */
function rangeOf(blockIds, located, index) {
	const blocks = blockIds.map((blockId) => located.get(blockId));
	const consecutive = blocks.every((block, position) => position === 0
		|| (block.parent === blocks[0].parent && block.index === blocks[0].index + position));
	if (!consecutive) {
		throw new IntentError('bad_message', `changes[${index}]: blockIds must be consecutive blocks of one parent, in order`, { change: index });
	}
	return blocks;
}

/**
 * This function runs the checks of step 4 that need the doc: `replaceText`
 * offsets inside the block's accepted-view text, and consecutive blocks.
 *
 * @method checkPlacement
 * @param {Array<Object>} changes Parsed changes
 * @param {Map<String, Object>} located From locateBlocks
 * @param {Map<String, Object>} viewBlocks The doc view's blocks by id
 * @throws {IntentError} `bad_message`
 * @public
 */
function checkPlacement(changes, located, viewBlocks) {
	changes.forEach((change, index) => {
		if (change.op === OPS.replaceText && change.to > viewBlocks.get(change.blockId).text.length) {
			throw new IntentError('bad_message', `changes[${index}]: to is past the end of the block's text`, { change: index });
		}
		if (change.op === OPS.deleteBlocks || change.op === OPS.replaceBlocks) {
			rangeOf(change.blockIds, located, index);
		}
	});
}

/**
 * @method pendingMarkId
 * @param {Node} node
 * @returns {String|null} The id of the first pending suggestion mark inside the node, or null
 * @private
 */
function pendingMarkId(node) {
	let id = null;
	node.descendants((child) => {
		const mark = child.marks.find((candidate) => candidate.type.name === SUGGESTION_INSERT || candidate.type.name === SUGGESTION_DELETE);
		if (mark && id === null) {
			id = mark.attrs.id ?? '';
		}
		return id === null;
	});
	return id;
}

/**
 * @method conflict
 * @param {String} message
 * @param {Object} details
 * @returns {IntentError}
 * @private
 */
function conflict(message, details) {
	return new IntentError('conflict', message, details);
}

/**
 * This function refuses changes whose targets are inside a pending
 * suggestion (step 6): a block inside a proposed block, a `replaceText` block
 * that holds suggestion marks or is not a textblock that takes them, and
 * wrapped blocks that hold suggestion marks (marks and proposed blocks never
 * nest, §2.3).
 *
 * @method checkConflicts
 * @param {Array<Object>} changes Parsed changes
 * @param {Map<String, Object>} located From locateBlocks
 * @param {Object} schema ProseMirror schema
 * @throws {IntentError} `conflict`, `details.suggestionId` (and `blockId`)
 * @public
 */
function checkConflicts(changes, located, schema) {
	for (const change of changes) {
		const targets = change.op === OPS.insertBlocks ? [change.after].filter((id) => id !== null)
			: change.op === OPS.replaceText ? [change.blockId] : change.blockIds;
		for (const blockId of targets) {
			const { node, parent } = located.get(blockId);
			if (parent !== null) {
				throw conflict('Target is inside a pending suggestion', { suggestionId: parent.attrs.id, blockId });
			}
			if (change.op === OPS.insertBlocks) {
				continue;
			}
			if (change.op === OPS.replaceText && !(node.isTextblock && node.type.allowsMarkType(schema.marks[SUGGESTION_INSERT]))) {
				throw conflict('replaceText needs a textblock that takes suggestion marks', { blockId });
			}
			const suggestionId = pendingMarkId(node);
			if (suggestionId !== null) {
				throw conflict('Target holds a pending suggestion', { suggestionId, blockId });
			}
		}
	}
}

module.exports = { locateBlocks, rangeOf, checkPlacement, checkConflicts };
