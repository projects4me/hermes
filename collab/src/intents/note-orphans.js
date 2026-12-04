/**
 * Keeps a note whose block is deleted (contract §1.5 `note`): after every
 * change of the editor content, an open note whose block is no longer in the
 * doc becomes `orphaned`, and stays until a person clears it. It watches a
 * doc for as long as the doc is loaded, whether or not an agent is connected.
 */
const Y = require('yjs');
const { BLOCK_ID_ATTRIBUTE, EDITOR_FIELD } = require('deltos');
const { hasOpenNotes, markOrphaned, openNotesOutside } = require('./note-store');

/** Origin of the transaction that orphans notes. */
const NOTES_ORIGIN = 'notes';

/** Docs already watched, so a doc loaded again gets one observer only. */
const watched = new WeakSet();

/**
 * @method blockIdsOf
 * @param {Y.XmlFragment|Y.XmlElement} parent
 * @param {Set<String>} [ids]
 * @returns {Set<String>} Every block id under `parent`
 * @private
 */
function blockIdsOf(parent, ids = new Set()) {
	for (const child of parent.toArray()) {
		if (child instanceof Y.XmlElement) {
			const blockId = child.getAttribute(BLOCK_ID_ATTRIBUTE);
			if (typeof blockId === 'string') {
				ids.add(blockId);
			}
			blockIdsOf(child, ids);
		}
	}
	return ids;
}

/**
 * This function orphans the open notes of a doc whose block is gone.
 *
 * @method orphanNotes
 * @param {Y.Doc} document
 * @public
 */
function orphanNotes(document) {
	if (!hasOpenNotes(document)) {
		return;
	}
	const orphans = openNotesOutside(document, blockIdsOf(document.getXmlFragment(EDITOR_FIELD)));
	if (orphans.length > 0) {
		markOrphaned(document, orphans, NOTES_ORIGIN);
	}
}

/**
 * This function watches a loaded doc: its notes are checked now and after
 * every change of its editor content. The watch ends with the doc.
 *
 * @method watchNoteOrphans
 * @param {Y.Doc} document
 * @public
 */
function watchNoteOrphans(document) {
	orphanNotes(document);
	if (watched.has(document)) {
		return;
	}
	watched.add(document);
	// A write from an observer is applied in a transaction of its own, after this one.
	document.getXmlFragment(EDITOR_FIELD).observeDeep(() => orphanNotes(document));
}

module.exports = { NOTES_ORIGIN, orphanNotes, watchNoteOrphans };
