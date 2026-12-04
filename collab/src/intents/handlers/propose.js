/**
 * The `propose` message (contract §1.5): suggested changes, applied at once
 * as suggestions in one Yjs transaction, all or none. The checks run in the
 * order of §1.4 and the agent gets the first failure only.
 */
const { parseProposeMessage } = require('../propose-message');
const { checkLeases, checkPending, checkReadSet, checkWriter } = require('../write-checks');
const { parseAgentContent } = require('../agent-content');
const { checkConflicts, checkPlacement, locateBlocks } = require('../proposal-targets');
const { transformProposal } = require('../proposal-transform');
const { readEditorDoc, writeEditorDoc } = require('../agent-write');
const { agentAttribution, agentOrigin, newSuggestionId } = require('../attribution');

/**
 * This function returns the handler of `propose`.
 *
 * @method createProposeHandler
 * @param {Object} options
 * @param {Function} options.view function(Y.Doc) → the doc view (doc-view)
 * @param {Function} options.hasConnectedWriter function(documentName) → Boolean
 * @param {Object} options.leases LeaseBook
 * @param {{maxChangesPerPropose: Number, maxOpenSuggestions: Number}} options.limits
 * @param {Function} [options.now] function() → Date
 * @returns {Function} function({session, document, message}) → `{suggestionIds, blockIds}`
 * @public
 */
function createProposeHandler({ view, hasConnectedWriter, leases, limits, now = () => new Date() }) {
	return function propose({ session, document, message }) {
		checkWriter(hasConnectedWriter(session.documentName));
		const { readSet, reason, changes, targets } = parseProposeMessage(message, limits);
		const docView = view(document);
		const viewBlocks = checkReadSet({ readSet, targets, blocks: docView.blocks });
		const doc = readEditorDoc(document);
		const located = locateBlocks(doc);
		checkPlacement(changes, located, viewBlocks);
		const parsed = changes.map((change, index) => (change.content ? { ...change, nodes: parseAgentContent(change.content, index) } : change));
		checkConflicts(parsed, located, doc.type.schema);
		checkLeases({ leases, session, targets });
		const open = docView.suggestions.filter((suggestion) => suggestion.requestId === session.requestId).length;
		checkPending({ open, adding: changes.length, limit: limits.maxOpenSuggestions, what: 'suggestions' });

		const takenIds = new Set(docView.suggestions.map((suggestion) => suggestion.id));
		const createdAt = now();
		const attributionOf = () => agentAttribution({ id: newSuggestionId(takenIds), session, reason, now: createdAt });
		const { doc: proposed, suggestionIds, blockIds } = transformProposal(doc, parsed, attributionOf);
		writeEditorDoc(document, proposed, agentOrigin(session.id));
		return { suggestionIds, blockIds };
	};
}

module.exports = { createProposeHandler };
