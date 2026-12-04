/**
 * The `notes` of an agent's view of a doc (contract §1.7), read from the
 * Y.Map `notes`.
 */
const NOTES_MAP = 'notes';

/**
 * This function returns the notes of a doc, oldest first (by `createdAt`,
 * then id, so every server lists them in the same order).
 *
 * @method viewNotes
 * @param {Y.Doc} ydoc
 * @returns {Array<Object>}
 * @private
 */
function viewNotes(ydoc) {
	const notes = [];
	ydoc.getMap(NOTES_MAP).forEach((value, key) => {
		const note = value && typeof value.toJSON === 'function' ? value.toJSON() : value;
		if (note && typeof note === 'object' && !Array.isArray(note)) {
			notes.push({ ...note, id: key });
		}
	});
	const sortKey = (note) => `${note.createdAt || ''}\u0000${note.id}`;
	return notes.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
}

module.exports = { NOTES_MAP, viewNotes };
