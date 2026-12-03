/**
 * Whether a connection may change the doc through a stateless request
 * (`version.name`, `restore`), and if not, the code it is refused with.
 */

/**
 * @method writeRefusal
 * @param {Object} options
 * @param {Object} options.connection Hocuspocus connection
 * @param {String|undefined} options.token The requester's Gaia token
 * @param {Boolean} options.locked Whether the doc is locked
 * @returns {String|null} `forbidden`, `doc_locked` or null when the request may go on
 * @public
 */
function writeRefusal({ connection, token, locked }) {
	// A locked doc makes every connection read-only, so only a read-only connection of an unlocked doc, or
	// one whose user lacks doc.update, is forbidden.
	if (token === undefined || connection.context?.mayUpdate === false || (connection.readOnly && !locked)) {
		return 'forbidden';
	}
	return locked ? 'doc_locked' : null;
}

module.exports = { writeRefusal };
