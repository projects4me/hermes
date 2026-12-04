/**
 * Reads the editor content of a live doc as a ProseMirror doc, and writes an
 * agent session's new content back in one Yjs transaction with the session's
 * origin (contract §1.5 "all changes or none", §1.8). As for a restore,
 * y-prosemirror's fragment update keeps the Yjs items of unchanged nodes, so
 * people's cursors and undo history survive.
 */
const { yXmlFragmentToProseMirrorRootNode, updateYFragment } = require('y-prosemirror');
const { EDITOR_FIELD } = require('deltos');
const { editorSchema } = require('./editor-schema');

/**
 * @method readEditorDoc
 * @param {Y.Doc} document
 * @returns {Node} The editor content as a ProseMirror doc
 * @public
 */
function readEditorDoc(document) {
	return yXmlFragmentToProseMirrorRootNode(document.getXmlFragment(EDITOR_FIELD), editorSchema());
}

/**
 * This function makes the doc's editor fragment equal to `target`, in one
 * transaction with `origin`. Content that does not fit the schema changes
 * nothing.
 *
 * @method writeEditorDoc
 * @param {Y.Doc} document
 * @param {Node} target ProseMirror doc
 * @param {String} origin `agent:<sessionId>`
 * @throws {Error} When `target` does not fit the schema
 * @public
 */
function writeEditorDoc(document, target, origin) {
	target.check();
	const fragment = document.getXmlFragment(EDITOR_FIELD);
	document.transact(() => {
		updateYFragment(document, fragment, target, { mapping: new Map(), isOMark: new Map() });
	}, origin);
}

module.exports = { readEditorDoc, writeEditorDoc };
