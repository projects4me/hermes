/**
 * The `stream.*` messages (contract §1.5 `stream`): a proposal written out as
 * it is generated. `stream.start` runs the checks of §1.4 in order (the agent
 * gets the first failure only), inserts an empty streaming proposed block and
 * leases it; `stream.update` and `stream.end` replace its content;
 * `stream.cancel` removes it.
 */
const { IntentError } = require('../intent-messages');
const { checkLeases, checkPending, checkReadSet, checkWriter } = require('../write-checks');
const { parseStreamContent, parseStreamId, parseStreamStart } = require('../stream-message');
const { parseAgentContent } = require('../agent-content');
const { checkConflicts, locateBlocks } = require('../proposal-targets');
const { OPS } = require('../propose-message');
const { transformProposal } = require('../proposal-transform');
const { readEditorDoc, writeEditorDoc } = require('../agent-write');
const { editorSchema } = require('../editor-schema');
const { emptyStreamContent } = require('../stream-content');
const { agentAttribution, agentOrigin, newSuggestionId } = require('../attribution');

/**
 * This function returns the handler of `stream.start`.
 *
 * @method createStreamStartHandler
 * @param {Object} options
 * @param {Function} options.view function(Y.Doc) → the doc view (doc-view)
 * @param {Function} options.hasConnectedWriter function(documentName) → Boolean
 * @param {Object} options.leases LeaseBook
 * @param {{maxOpenStreams: Number, maxLeases: Number, maxOpenSuggestions: Number}} options.limits
 * @param {Function} [options.now] function() → Date
 * @returns {Function} function({session, document, message, work}) → `{suggestionIds, blockIds, leaseId}`
 * @public
 */
function createStreamStartHandler({ view, hasConnectedWriter, leases, limits, now = () => new Date() }) {
	return function streamStart({ session, document, message, work }) {
		checkWriter(hasConnectedWriter(session.documentName));
		const { streamId, readSet, after, reason, targets } = parseStreamStart(message);
		if (work.streams.isUsed(streamId)) {
			throw new IntentError('bad_message', 'streamId was used before in this session', { streamId });
		}
		const docView = view(document);
		checkReadSet({ readSet, targets, blocks: docView.blocks });
		const doc = readEditorDoc(document);
		const change = { op: OPS.insertBlocks, after, nodes: emptyStreamContent(editorSchema()), streaming: true };
		checkConflicts([change], locateBlocks(doc), doc.type.schema);
		checkLeases({ leases, session, targets });
		checkPending({ open: work.streams.count(), adding: 1, limit: limits.maxOpenStreams, what: 'streams' });
		checkPending({ open: work.leaseCount(), adding: 1, limit: limits.maxLeases, what: 'leases' });
		const open = docView.suggestions.filter((suggestion) => suggestion.requestId === session.requestId).length;
		checkPending({ open, adding: 1, limit: limits.maxOpenSuggestions, what: 'suggestions' });

		const takenIds = new Set(docView.suggestions.map((suggestion) => suggestion.id));
		const attributionOf = () => agentAttribution({ id: newSuggestionId(takenIds), session, reason, now: now() });
		const { doc: proposed, suggestionIds, blockIds } = transformProposal(doc, [change], attributionOf);
		writeEditorDoc(document, proposed, agentOrigin(session.id));
		const lease = work.grantLease(blockIds, streamId);
		work.streams.add({ streamId, blockId: blockIds[0], leaseId: lease.id });
		return { suggestionIds, blockIds, leaseId: lease.id };
	};
}

/**
 * This function turns a stream's content into nodes; an empty list is the
 * empty block a stream starts with.
 *
 * @method streamNodes
 * @param {Array<Object>} content
 * @returns {Array<Node>}
 * @throws {IntentError} `invalid_content`
 * @private
 */
function streamNodes(content) {
	return content.length === 0 ? emptyStreamContent(editorSchema()) : parseAgentContent(content, 0);
}

/**
 * This function returns the handler of `stream.update`. Its reply may wait
 * for the stream's next write (session-streams), so it answers through
 * `control.defer()`.
 *
 * @method createStreamUpdateHandler
 * @returns {Function} function({message, work, control}) → undefined
 * @public
 */
function createStreamUpdateHandler() {
	return function streamUpdate({ message, work, control }) {
		const streamId = parseStreamId(message);
		const content = parseStreamContent(message, false);
		if (!work.streams.ids().includes(streamId)) {
			throw new IntentError('not_found', 'Unknown or removed stream', { streamId });
		}
		const nodes = streamNodes(content);
		work.streams.update(streamId, nodes, control.defer());
	};
}

/**
 * This function returns the handler of `stream.end`.
 *
 * @method createStreamEndHandler
 * @returns {Function} function({message, work}) → `{removed}`
 * @public
 */
function createStreamEndHandler() {
	return function streamEnd({ message, work }) {
		const streamId = parseStreamId(message);
		const content = parseStreamContent(message, true);
		if (!work.streams.ids().includes(streamId)) {
			throw new IntentError('not_found', 'Unknown or removed stream', { streamId });
		}
		const nodes = content === undefined || content.length === 0 ? content : parseAgentContent(content, 0);
		const { removed } = work.streams.end(streamId, nodes);
		return { removed };
	};
}

/**
 * This function returns the handler of `stream.cancel`.
 *
 * @method createStreamCancelHandler
 * @returns {Function} function({message, work}) → `{}`
 * @public
 */
function createStreamCancelHandler() {
	return function streamCancel({ message, work }) {
		const streamId = parseStreamId(message);
		if (work.streams.remove(streamId) === null) {
			throw new IntentError('not_found', 'Unknown or removed stream', { streamId });
		}
		return {};
	};
}

module.exports = { createStreamStartHandler, createStreamUpdateHandler, createStreamEndHandler, createStreamCancelHandler };
