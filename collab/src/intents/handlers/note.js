/**
 * The `note` message (contract §1.5): a review note on a block, stored in the
 * Y.Map `notes` with the attribution of §1.8. The checks run in the order of
 * §1.4 and the agent gets the first failure only.
 */
const { IntentError } = require('../intent-messages');
const { checkLeases, checkPending, checkReadSet, checkWriter } = require('../write-checks');
const { parseNote } = require('../note-message');
const { agentAttribution, agentOrigin, newNoteId } = require('../attribution');
const { NOTE_STATES, addNote, noteIds } = require('../note-store');

/**
 * This function returns the handler of `note`.
 *
 * @method createNoteHandler
 * @param {Object} options
 * @param {Function} options.view function(Y.Doc) → the doc view (doc-view)
 * @param {Function} options.hasConnectedWriter function(documentName) → Boolean
 * @param {Object} options.leases LeaseBook
 * @param {{maxOpenNotes: Number}} options.limits
 * @param {Function} [options.now] function() → Date
 * @returns {Function} function({session, document, message}) → `{noteId}`
 * @public
 */
function createNoteHandler({ view, hasConnectedWriter, leases, limits, now = () => new Date() }) {
	return function note({ session, document, message }) {
		checkWriter(hasConnectedWriter(session.documentName));
		const { readSet, blockId, text, quote, severity } = parseNote(message);
		const docView = view(document);
		const block = checkReadSet({ readSet, targets: [blockId], blocks: docView.blocks }).get(blockId);
		if (quote !== null && quote.to > block.text.length) {
			throw new IntentError('bad_message', 'quote is past the end of the block\'s text');
		}
		if (block.parentId !== null) {
			const suggestion = docView.suggestions.find((candidate) => candidate.blockIds.includes(block.parentId));
			throw new IntentError('conflict', 'Target is inside a pending suggestion', { suggestionId: suggestion?.id ?? null, blockId });
		}
		checkLeases({ leases, session, targets: [blockId] });
		const open = docView.notes.filter((candidate) => candidate.requestId === session.requestId && candidate.state === NOTE_STATES.open).length;
		checkPending({ open, adding: 1, limit: limits.maxOpenNotes, what: 'notes' });

		const { reason: _reason, ...attribution } = agentAttribution({ id: newNoteId(noteIds(document)), session, now: now() });
		addNote(document, { ...attribution, blockId, text, quote, severity, state: NOTE_STATES.open }, agentOrigin(session.id));
		return { noteId: attribution.id };
	};
}

module.exports = { createNoteHandler };
