/**
 * Writes review notes to the Y.Map `notes` of a doc (contract §1.5 `note`):
 * one Y.Map per note, keyed by its id, so a person can change its `state`
 * without rewriting the note. Notes are saved with the state and never
 * rendered into `html`.
 */
const Y = require('yjs');
const { NOTES_MAP } = require('./note-view');

const NOTE_STATES = Object.freeze({ open: 'open', resolved: 'resolved', dismissed: 'dismissed', orphaned: 'orphaned' });

/**
 * This function adds a note in one transaction.
 *
 * @method addNote
 * @param {Y.Doc} document
 * @param {Object} note `{id, blockId, text, quote, severity, state, source, authorId, actedFor, requestId, createdAt}`
 * @param {*} origin Origin of the transaction
 * @public
 */
function addNote(document, note, origin) {
	const entry = new Y.Map();
	document.transact(() => {
		document.getMap(NOTES_MAP).set(note.id, entry);
		for (const [key, value] of Object.entries(note)) {
			if (key !== 'id') {
				entry.set(key, value);
			}
		}
	}, origin);
}

/**
 * @method noteIds
 * @param {Y.Doc} document
 * @returns {Set<String>} The ids of every note of the doc
 * @public
 */
function noteIds(document) {
	return new Set(document.getMap(NOTES_MAP).keys());
}

/**
 * This function returns the ids of the open notes whose block is not in
 * `blockIds`.
 *
 * @method openNotesOutside
 * @param {Y.Doc} document
 * @param {Set<String>} blockIds Block ids in the doc
 * @returns {Array<String>}
 * @public
 */
function openNotesOutside(document, blockIds) {
	const ids = [];
	document.getMap(NOTES_MAP).forEach((entry, id) => {
		if (entry instanceof Y.Map && entry.get('state') === NOTE_STATES.open && !blockIds.has(entry.get('blockId'))) {
			ids.push(id);
		}
	});
	return ids;
}

/**
 * @method hasOpenNotes
 * @param {Y.Doc} document
 * @returns {Boolean}
 * @public
 */
function hasOpenNotes(document) {
	for (const entry of document.getMap(NOTES_MAP).values()) {
		if (entry instanceof Y.Map && entry.get('state') === NOTE_STATES.open) {
			return true;
		}
	}
	return false;
}

/**
 * This function marks notes `orphaned` in one transaction.
 *
 * @method markOrphaned
 * @param {Y.Doc} document
 * @param {Array<String>} ids
 * @param {*} origin Origin of the transaction
 * @public
 */
function markOrphaned(document, ids, origin) {
	const notes = document.getMap(NOTES_MAP);
	document.transact(() => ids.forEach((id) => notes.get(id).set('state', NOTE_STATES.orphaned)), origin);
}

module.exports = { NOTE_STATES, addNote, noteIds, openNotesOutside, hasOpenNotes, markOrphaned };
