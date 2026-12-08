/**
 * Which blocks one Yjs transaction touched, from the events of an
 * `observeDeep` on the editor fragment (contract §1.7 `authors`, `by`): every
 * block with an id that holds a changed type, and every block the transaction
 * added to the fragment. Blocks it only removed are not touched.
 */
const Y = require('yjs');
const { BLOCK_ID_ATTRIBUTE } = require('deltos');
const { personIdOf } = require('./feed-origin');

/**
 * @method blockIdAttribute
 * @param {*} type
 * @returns {String|null} The block id of an element, or null
 * @private
 */
function blockIdAttribute(type) {
	if (!(type instanceof Y.XmlElement)) {
		return null;
	}
	const blockId = type.getAttribute(BLOCK_ID_ATTRIBUTE);
	return typeof blockId === 'string' && blockId !== '' ? blockId : null;
}

/**
 * This function adds the ids of `type` and of the elements above it, up to
 * the fragment.
 *
 * @method addEnclosing
 * @param {*} type A changed Yjs type
 * @param {Y.XmlFragment} fragment
 * @param {Set<String>} ids
 * @private
 */
function addEnclosing(type, fragment, ids) {
	for (let node = type; node && node !== fragment; node = node.parent) {
		const blockId = blockIdAttribute(node);
		if (blockId !== null) {
			ids.add(blockId);
		}
	}
}

/**
 * This function returns the ids of the blocks a transaction touched.
 *
 * @method touchedBlockIds
 * @param {Array<Y.YEvent>} events The events of one `observeDeep` call on the fragment
 * @param {Y.XmlFragment} fragment The editor fragment
 * @returns {Array<String>} In the order first seen
 * @public
 */
function touchedBlockIds(events, fragment) {
	const ids = new Set();
	for (const event of events) {
		if (event.target === fragment) {
			for (const item of event.changes.added) {
				const blockId = blockIdAttribute(item.content.type);
				if (blockId !== null) {
					ids.add(blockId);
				}
			}
		} else {
			addEnclosing(event.target, fragment, ids);
		}
	}
	return [...ids];
}

/**
 * This function calls `onTouch(userId, blockIds)` for every transaction of a
 * person connection that touches blocks of the fragment. Other origins are
 * ignored.
 *
 * @method observePersonTouches
 * @param {Y.XmlFragment} fragment The editor fragment
 * @param {Function} onTouch Called with the user id and the touched block ids
 * @returns {Function} Stops observing
 * @public
 */
function observePersonTouches(fragment, onTouch) {
	const observer = (events, transaction) => {
		const userId = personIdOf(transaction.origin);
		if (userId === null) {
			return;
		}
		const blockIds = touchedBlockIds(events, fragment);
		if (blockIds.length > 0) {
			onTouch(userId, blockIds);
		}
	};
	fragment.observeDeep(observer);
	return () => fragment.unobserveDeep(observer);
}

module.exports = { observePersonTouches, touchedBlockIds };
