/**
 * The shape of a `propose` message (contract §1.5, step 1 of §1.4): its read
 * set, reason and changes, and the blocks each change targets.
 */
const { IntentError } = require('./intent-messages');
const { isShortString, parseReadSet } = require('./write-checks');

const MAX_REASON_LENGTH = 500;
const MAX_BLOCK_IDS = 1000;

const OPS = Object.freeze({
	insertBlocks: 'insertBlocks',
	replaceText: 'replaceText',
	deleteBlocks: 'deleteBlocks',
	replaceBlocks: 'replaceBlocks'
});

/**
 * @method badChange
 * @param {Number} index
 * @param {String} problem
 * @returns {IntentError}
 * @private
 */
function badChange(index, problem) {
	return new IntentError('bad_message', `changes[${index}]: ${problem}`, { change: index });
}

/**
 * @method isOffset
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isOffset(value) {
	return Number.isSafeInteger(value) && value >= 0;
}

/**
 * @method parseContent
 * @param {*} content
 * @param {Number} index
 * @returns {Array<Object>}
 * @private
 */
function parseContent(content, index) {
	if (!Array.isArray(content) || content.length === 0) {
		throw badChange(index, 'content must be a non-empty list of block nodes');
	}
	return content;
}

/**
 * @method parseBlockIds
 * @param {*} blockIds
 * @param {Number} index
 * @returns {Array<String>}
 * @private
 */
function parseBlockIds(blockIds, index) {
	if (!Array.isArray(blockIds) || blockIds.length === 0 || blockIds.length > MAX_BLOCK_IDS
		|| !blockIds.every((blockId) => isShortString(blockId)) || new Set(blockIds).size !== blockIds.length) {
		throw badChange(index, 'blockIds must be a non-empty list of distinct block ids');
	}
	return [...blockIds];
}

/**
 * This function checks one change and returns it with the blocks it targets.
 *
 * @method parseChange
 * @param {*} change
 * @param {Number} index
 * @returns {{change: Object, targets: Array<String>}}
 * @throws {IntentError} `bad_message`
 * @private
 */
function parseChange(change, index) {
	if (!change || typeof change !== 'object' || Array.isArray(change)) {
		throw badChange(index, 'must be an object');
	}
	switch (change.op) {
		case OPS.insertBlocks: {
			if (change.after !== null && !isShortString(change.after)) {
				throw badChange(index, 'after must be a block id or null');
			}
			const content = parseContent(change.content, index);
			return { change: { op: change.op, after: change.after, content }, targets: change.after === null ? [] : [change.after] };
		}
		case OPS.replaceText: {
			if (!isShortString(change.blockId)) {
				throw badChange(index, 'blockId must be a block id');
			}
			if (!isOffset(change.from) || !isOffset(change.to) || change.from > change.to) {
				throw badChange(index, 'from and to must be offsets with 0 <= from <= to');
			}
			if (typeof change.text !== 'string') {
				throw badChange(index, 'text must be a string');
			}
			if (change.from === change.to && change.text === '') {
				throw badChange(index, 'replaceText changes nothing');
			}
			const { op, blockId, from, to, text } = change;
			return { change: { op, blockId, from, to, text }, targets: [blockId] };
		}
		case OPS.deleteBlocks: {
			const blockIds = parseBlockIds(change.blockIds, index);
			return { change: { op: change.op, blockIds }, targets: blockIds };
		}
		case OPS.replaceBlocks: {
			const blockIds = parseBlockIds(change.blockIds, index);
			const content = parseContent(change.content, index);
			return { change: { op: change.op, blockIds, content }, targets: blockIds };
		}
		default:
			throw badChange(index, `op must be one of ${Object.values(OPS).join(', ')}`);
	}
}

/**
 * This function checks the shape and limits of a `propose`.
 *
 * @method parseProposeMessage
 * @param {Object} message
 * @param {{maxChangesPerPropose: Number}} limits
 * @returns {{readSet: Array<Object>, reason: String|null, changes: Array<Object>, targets: Array<String>}}
 *   `targets` lists every block the changes target, each once
 * @throws {IntentError} `bad_message`, `too_large`
 * @public
 */
function parseProposeMessage(message, { maxChangesPerPropose }) {
	const readSet = parseReadSet(message.readSet);
	const reason = message.reason ?? null;
	if (reason !== null && (typeof reason !== 'string' || reason.length > MAX_REASON_LENGTH)) {
		throw new IntentError('bad_message', `reason must be a string of at most ${MAX_REASON_LENGTH} characters`);
	}
	if (!Array.isArray(message.changes) || message.changes.length === 0) {
		throw new IntentError('bad_message', 'changes must be a non-empty list');
	}
	if (message.changes.length > maxChangesPerPropose) {
		throw new IntentError('too_large', `At most ${maxChangesPerPropose} changes per propose`, { limit: maxChangesPerPropose });
	}
	const changes = [];
	const targets = [];
	message.changes.forEach((raw, index) => {
		const parsed = parseChange(raw, index);
		const repeated = parsed.targets.find((blockId) => targets.includes(blockId));
		if (repeated !== undefined) {
			// One block, one change: two changes of one message on a block would depend on their order.
			throw badChange(index, `block ${repeated} is a target of an earlier change`);
		}
		changes.push(parsed.change);
		targets.push(...parsed.targets);
	});
	return { readSet, reason, changes, targets };
}

module.exports = { OPS, MAX_REASON_LENGTH, parseProposeMessage };
