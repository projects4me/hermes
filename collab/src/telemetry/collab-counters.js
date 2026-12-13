/**
 * This function creates the collab server's in-memory counters. The code
 * that does the work only increments them; the OTel instruments read them at
 * collection time (see collab-instruments.js).
 *
 * @method createCollabCounters
 * @returns {{syncMessages: Number, syncErrors: Number, persistenceWrites: Number, persistenceFailures: Number}}
 * @public
 */
function createCollabCounters() {
	return { syncMessages: 0, syncErrors: 0, persistenceWrites: 0, persistenceFailures: 0 };
}

module.exports = { createCollabCounters };
