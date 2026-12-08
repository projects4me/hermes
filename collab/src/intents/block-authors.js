/**
 * The people who wrote each block of a doc (contract §1.7 `authors`, D-037):
 * a Y.Map `blockAuthors` in the doc, block id → user ids in first-write order,
 * so it is saved and loaded with the doc. Only updates of person connections
 * count; agents' writes, restores and the server's own transactions do not.
 * It watches a doc for as long as the doc is loaded, whether or not an agent
 * is connected.
 */
const { EDITOR_FIELD } = require('deltos');
const { observePersonTouches } = require('./block-touches');

const BLOCK_AUTHORS_MAP = 'blockAuthors';

/** Origin of the transaction that records authors. */
const AUTHORS_ORIGIN = 'authors';

/** At most this many authors are kept per block; later ones are not recorded. */
const MAX_AUTHORS = 100;

/** Docs already watched, so a doc loaded again gets one observer only. */
const watched = new WeakSet();

/**
 * @method readBlockAuthors
 * @param {Y.Doc} ydoc
 * @returns {Map<String, Array<String>>} Block id → user ids, for the blocks someone wrote
 * @public
 */
function readBlockAuthors(ydoc) {
	const authors = new Map();
	ydoc.getMap(BLOCK_AUTHORS_MAP).forEach((value, blockId) => {
		const userIds = normalAuthors(value);
		if (userIds.length > 0) {
			authors.set(blockId, userIds);
		}
	});
	return authors;
}

/**
 * @method normalAuthors
 * @param {*} value A stored entry of the map, possibly malformed
 * @returns {Array<String>} Its user ids: non-empty strings, without repeats, at most MAX_AUTHORS
 * @private
 */
function normalAuthors(value) {
	if (!Array.isArray(value)) {
		return [];
	}
	const userIds = new Set();
	for (const userId of value) {
		if (userIds.size >= MAX_AUTHORS) {
			break;
		}
		if (typeof userId === 'string' && userId !== '') {
			userIds.add(userId);
		}
	}
	return [...userIds];
}

/**
 * This function adds a person to the authors of some blocks, after the ones
 * already there.
 *
 * @method addAuthor
 * @param {Y.Doc} document
 * @param {String} userId
 * @param {Array<String>} blockIds
 * @public
 */
function addAuthor(document, userId, blockIds) {
	const map = document.getMap(BLOCK_AUTHORS_MAP);
	const updates = [];
	for (const blockId of blockIds) {
		const authors = normalAuthors(map.get(blockId));
		if (!authors.includes(userId) && authors.length < MAX_AUTHORS) {
			updates.push([blockId, [...authors, userId]]);
		}
	}
	if (updates.length === 0) {
		return;
	}
	document.transact(() => {
		for (const [blockId, authors] of updates) {
			map.set(blockId, authors);
		}
	}, AUTHORS_ORIGIN);
}

/**
 * This function records, from now on, the authors of the blocks a person's
 * update touches. The watch ends with the doc.
 *
 * @method watchBlockAuthors
 * @param {Y.Doc} document
 * @public
 */
function watchBlockAuthors(document) {
	if (watched.has(document)) {
		return;
	}
	watched.add(document);
	// A write from an observer is applied in a transaction of its own, after this one.
	observePersonTouches(document.getXmlFragment(EDITOR_FIELD), (userId, blockIds) => addAuthor(document, userId, blockIds));
}

module.exports = { AUTHORS_ORIGIN, BLOCK_AUTHORS_MAP, MAX_AUTHORS, addAuthor, readBlockAuthors, watchBlockAuthors };
