/**
 * An agent's view of a doc (contract §1.4, §1.7): what the intent API sends in
 * a `snapshot` and compares to build `changes`. Built from a Y.Doc through
 * Deltos `editorJson`; it reads the doc and never changes it.
 *
 * - `blocks`: the accepted blocks in document order. A top-level block has
 *   `parentId: null`; the children of a proposed block with op `delete` are
 *   accepted content waiting to be removed, listed with `parentId` set to the
 *   proposed block's id. A proposed block itself is not a block of the view,
 *   and the content of one with op `insert` is not accepted content: it shows
 *   only in `suggestions` (§1.7 "changes inside a pending suggestion only change
 *   the suggestions list").
 * - `suggestions`: the pending suggestions, one per suggestion id.
 * - `notes`: the notes of the Y.Map `notes`.
 *
 * Every block carries `authors`, the people who wrote it (block-authors.js),
 * empty when nobody has written it since authors were recorded.
 *
 * The doc is expected to be normalized (Deltos, §2.1); a block without an id,
 * or with an id already seen earlier in the doc, cannot be addressed and is
 * left out until the normalize step gives it one.
 */
const { editorJson } = require('deltos');
const { blockHash, plainText, viewBlocks } = require('./block-view');
const { viewSuggestions } = require('./suggestion-view');
const { NOTES_MAP, viewNotes } = require('./note-view');
const { readBlockAuthors } = require('./block-authors');

/**
 * This function builds the agent's view of a doc.
 *
 * @method buildDocView
 * @param {Y.Doc} ydoc
 * @returns {{blocks: Array<Object>, suggestions: Array<Object>, notes: Array<Object>}}
 * @public
 */
function buildDocView(ydoc) {
	const doc = editorJson(ydoc);
	const authors = readBlockAuthors(ydoc);
	const blocks = viewBlocks(doc).map((block) => ({ ...block, authors: authors.get(block.blockId) ?? [] }));
	return { blocks, suggestions: viewSuggestions(doc), notes: viewNotes(ydoc) };
}

module.exports = { NOTES_MAP, blockHash, buildDocView, plainText };
