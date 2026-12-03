/**
 * Opens a version's saved snapshot on a temporary Y.Doc at the server's
 * schema version (contract §2.4): a lower version is migrated with Deltos'
 * migrations, a higher one is refused. The live doc is never touched.
 */
const Y = require('yjs');
const { migrate } = require('deltos');

/**
 * This function decodes a snapshot and brings it to the server's schema.
 * The caller destroys the returned doc.
 *
 * @method openSnapshot
 * @param {String} state The snapshot, base64 (`Y.encodeStateAsUpdate`)
 * @returns {{status: String, ydoc: Y.Doc|null}} `current` or `migrated` with the doc; `too_new` without one
 * @throws {Error} When the snapshot or its schema version is invalid
 * @public
 */
function openSnapshot(state) {
	const ydoc = new Y.Doc();
	try {
		Y.applyUpdate(ydoc, Buffer.from(state, 'base64'));
		const { status } = migrate(ydoc);
		if (status === 'too_new') {
			ydoc.destroy();
			return { status, ydoc: null };
		}
		return { status, ydoc };
	} catch (error) {
		ydoc.destroy();
		throw error;
	}
}

module.exports = { openSnapshot };
