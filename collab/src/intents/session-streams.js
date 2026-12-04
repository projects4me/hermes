/**
 * The open streams of one agent session (contract §1.5 `stream`) and the
 * pace of their updates: a stream's content is written at most once per
 * `COLLAB_STREAM_APPLY_MS`. An update that arrives sooner waits for the end
 * of the interval; when a newer one arrives first, the waiting one is
 * answered `ok` with `coalesced: true` and only the newest is written.
 * Replies are sent through the `reply` of each update, so a waiting update
 * does not hold up the session's other messages.
 */
const { IntentError } = require('./intent-messages');
const { removeStreamBlock, writeStreamContent } = require('./stream-content');

/**
 * @method notFound
 * @param {String} streamId
 * @returns {IntentError}
 * @private
 */
function notFound(streamId) {
	return new IntentError('not_found', 'Unknown or removed stream', { streamId });
}

/**
 * @class SessionStreams
 * @public
 */
class SessionStreams {
	/**
	 * @param {Object} options
	 * @param {Y.Doc} options.document
	 * @param {String} options.origin `agent:<sessionId>`, the origin of the stream's writes
	 * @param {Number} options.applyMs Least time between two written updates of one stream
	 * @param {Function} [options.now] function() → milliseconds
	 * @param {Function} [options.setTimer] As setTimeout
	 * @param {Function} [options.clearTimer] As clearTimeout
	 * @param {Function} [options.onClosed] function(stream), called once when a stream is closed for any reason
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ document, origin, applyMs, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onClosed = () => {}, logger = console }) {
		Object.assign(this, { document, origin, applyMs, now, setTimer, clearTimer, onClosed, logger });
		this.streams = new Map();
		this.used = new Set();
	}

	/**
	 * @method count
	 * @returns {Number} Open streams
	 * @public
	 */
	count() {
		return this.streams.size;
	}

	/**
	 * @method isUsed
	 * @param {String} streamId
	 * @returns {Boolean} Whether the session opened a stream with the id before (open or not)
	 * @public
	 */
	isUsed(streamId) {
		return this.used.has(streamId);
	}

	/**
	 * @method ids
	 * @returns {Array<String>} The open streams' ids
	 * @public
	 */
	ids() {
		return [...this.streams.keys()];
	}

	/**
	 * This function records a stream whose proposed block was just inserted.
	 *
	 * @method add
	 * @param {{streamId: String, blockId: String, leaseId: String}} stream
	 * @public
	 */
	add({ streamId, blockId, leaseId }) {
		this.used.add(streamId);
		this.streams.set(streamId, { streamId, blockId, leaseId, appliedAt: this.now(), hasContent: false, pending: null, timer: null });
	}

	/**
	 * This function takes one `stream.update`: writes it now, or keeps it for
	 * the end of the interval.
	 *
	 * @method update
	 * @param {String} streamId
	 * @param {Array<Node>} nodes The content so far
	 * @param {{ok: Function, error: Function}} reply Answers the update
	 * @throws {IntentError} `not_found`
	 * @public
	 */
	update(streamId, nodes, reply) {
		const stream = this.open(streamId);
		const elapsed = this.now() - stream.appliedAt;
		if (stream.timer === null && elapsed >= this.applyMs) {
			this.write(stream, nodes);
			reply.ok({});
			return;
		}
		stream.pending?.reply.ok({ coalesced: true });
		stream.pending = { nodes, reply };
		if (stream.timer === null) {
			stream.timer = this.setTimer(() => this.flush(streamId), Math.max(0, this.applyMs - elapsed));
		}
	}

	/**
	 * This function ends a stream: its final content (or its last update) is
	 * written with `streaming: false`; a stream without content is removed.
	 *
	 * @method end
	 * @param {String} streamId
	 * @param {Array<Node>|null|undefined} nodes The final content; an empty list removes the stream, undefined keeps
	 *   the last update
	 * @returns {{removed: Boolean, stream: Object}}
	 * @throws {IntentError} `not_found`
	 * @public
	 */
	end(streamId, nodes) {
		const stream = this.open(streamId);
		const pending = this.forget(stream);
		const final = nodes !== undefined ? nodes : pending?.nodes ?? null;
		pending?.reply.ok(nodes !== undefined ? { coalesced: true } : {});
		if ((final === null && !stream.hasContent) || (Array.isArray(final) && final.length === 0)) {
			removeStreamBlock(this.document, stream.blockId, this.origin);
			return { removed: true, stream };
		}
		if (!writeStreamContent(this.document, { blockId: stream.blockId, nodes: final, streaming: false, origin: this.origin })) {
			throw notFound(streamId);
		}
		return { removed: false, stream };
	}

	/**
	 * This function removes a stream and its proposed block (`stream.cancel`,
	 * lease end, session end). A waiting update is answered `not_found`.
	 *
	 * @method remove
	 * @param {String} streamId
	 * @returns {Object|null} The removed stream, null when it was not open
	 * @public
	 */
	remove(streamId) {
		const stream = this.streams.get(streamId);
		if (!stream) {
			return null;
		}
		this.forget(stream)?.reply.error(notFound(streamId));
		removeStreamBlock(this.document, stream.blockId, this.origin);
		return stream;
	}

	/**
	 * @method open
	 * @param {String} streamId
	 * @returns {Object} The open stream
	 * @throws {IntentError} `not_found`
	 * @private
	 */
	open(streamId) {
		const stream = this.streams.get(streamId);
		if (!stream) {
			throw notFound(streamId);
		}
		return stream;
	}

	/**
	 * This function closes a stream's bookkeeping and reports it closed.
	 *
	 * @method forget
	 * @param {Object} stream
	 * @returns {Object|null} Its waiting update, if any
	 * @private
	 */
	forget(stream) {
		if (stream.timer !== null) {
			this.clearTimer(stream.timer);
		}
		this.streams.delete(stream.streamId);
		this.onClosed(stream);
		return stream.pending;
	}

	/**
	 * This function writes the waiting update of a stream at the end of its interval.
	 *
	 * @method flush
	 * @param {String} streamId
	 * @private
	 */
	flush(streamId) {
		const stream = this.streams.get(streamId);
		if (!stream || stream.pending === null) {
			return;
		}
		const { nodes, reply } = stream.pending;
		stream.pending = null;
		stream.timer = null;
		try {
			this.write(stream, nodes);
			reply.ok({});
		} catch (error) {
			if (!(error instanceof IntentError)) {
				this.logger.error(`collab: stream update not written (${error.name})`);
			}
			reply.error(error instanceof IntentError ? error : new IntentError('internal', 'Unexpected server failure'));
		}
	}

	/**
	 * @method write
	 * @param {Object} stream
	 * @param {Array<Node>} nodes
	 * @throws {IntentError} `not_found` when the proposed block is gone
	 * @private
	 */
	write(stream, nodes) {
		if (!writeStreamContent(this.document, { blockId: stream.blockId, nodes, streaming: true, origin: this.origin })) {
			this.forget(stream);
			throw notFound(stream.streamId);
		}
		stream.appliedAt = this.now();
		stream.hasContent = true;
	}
}

module.exports = { SessionStreams };
