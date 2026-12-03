/**
 * Applies a version's editor content to the live doc as a minimal diff
 * (contract §3.2, D-028): y-prosemirror's fragment update keeps the Yjs
 * items of unchanged nodes, so clients keep their connection, their cursor
 * where its text survives and their undo history. Only the editor fragment
 * changes; `meta`, `notes` and other shared types are left alone.
 */
const { getSchema } = require('@tiptap/core');
const { yXmlFragmentToProseMirrorRootNode, updateYFragment } = require('y-prosemirror');
const { EDITOR_FIELD, editorExtensions } = require('deltos');

/** Origin of the Yjs transaction a restore is applied in. */
const RESTORE_ORIGIN = 'restore';

const schema = getSchema(editorExtensions());

/**
 * This function makes the live doc's editor fragment equal to the version's,
 * in one transaction with origin `restore`.
 *
 * @method restoreFragment
 * @param {Y.Doc} document The live doc
 * @param {Y.Doc} version The version's doc, at the server's schema version
 * @throws {Error} When the version's content does not fit the schema
 * @public
 */
function restoreFragment(document, version) {
	// Built before the transaction, so content that does not fit the schema changes nothing.
	const target = yXmlFragmentToProseMirrorRootNode(version.getXmlFragment(EDITOR_FIELD), schema);
	target.check();
	const fragment = document.getXmlFragment(EDITOR_FIELD);
	document.transact(() => {
		updateYFragment(document, fragment, target, { mapping: new Map(), isOMark: new Map() });
	}, RESTORE_ORIGIN);
}

module.exports = { restoreFragment, RESTORE_ORIGIN };
