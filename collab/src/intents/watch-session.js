/**
 * One watch connection on `/intents` (contract §1.11): after `watching` it
 * sends `activity` for the docs whose AI mode, read with the watch's token,
 * is `mine` or `everywhere`. A watch writes nothing: every frame it sends is
 * refused with `forbidden`, within the message rate of an agent session.
 *
 * Only types, codes and ids are logged: never a token or a frame.
 */
const { CLOSE_EVENTS, IntentError, errorFrame, watchingFrame, activityFrame, stoppedFrame } = require('./intent-messages');
const { MessageLimiter } = require('./message-limiter');

/** The AI modes in which Clio may act unprompted (Gaia Docs D-013). */
const PROACTIVE_MODES = new Set(['mine', 'everywhere']);
const MAX_REF_LENGTH = 100;

/**
 * @class WatchSession
 * @public
 */
class WatchSession {
	/**
	 * @param {Object} options
	 * @param {WebSocket} options.socket The upgraded `ws` socket, its `watch` already received
	 * @param {String} options.id
	 * @param {String} options.token The watch's token, for its doc reads; never logged
	 * @param {Number} options.maxFrameBytes
	 * @param {Number} options.messagesPerSecond
	 * @param {Function} options.onEnd function(session), once, when the watch ends
	 * @param {Function} [options.now] function() → milliseconds
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ socket, id, token, maxFrameBytes, messagesPerSecond, onEnd, now = Date.now, logger = console }) {
		Object.assign(this, { socket, id, token, maxFrameBytes, onEnd, logger });
		this.limiter = new MessageLimiter({ perSecond: messagesPerSecond, now });
		this.docs = new Map();
		this.reads = new Map();
		this.open = false;
	}

	/**
	 * This function sends `watching` and starts listening to the socket.
	 *
	 * @method start
	 * @param {Number} activityIntervalMs
	 * @public
	 */
	start(activityIntervalMs) {
		this.open = true;
		this.socket.on('message', (data, isBinary) => this.receive(data, isBinary));
		this.socket.on('close', () => this.finish());
		this.send(watchingFrame({ watchId: this.id, activityIntervalMs }));
		this.logger.log(`collab: watch ${this.id} open`);
	}

	/**
	 * This function numbers a read of a doc that starts.
	 *
	 * @method startRead
	 * @param {String} docId
	 * @returns {Number} The read's number, for setDoc
	 * @public
	 */
	startRead(docId) {
		const read = (this.reads.get(docId) ?? 0) + 1;
		this.reads.set(docId, read);
		return read;
	}

	/**
	 * This function records what the watch's token reads of a doc, unless a
	 * later read of it started meanwhile.
	 *
	 * @method setDoc
	 * @param {String} docId
	 * @param {{projectId: String, aiMode: String}|null} doc null when Gaia refuses the read
	 * @param {Number} read The number startRead gave the read
	 * @public
	 */
	setDoc(docId, doc, read) {
		if (read !== this.reads.get(docId)) {
			return;
		}
		if (doc === null) {
			this.docs.delete(docId);
		} else {
			this.docs.set(docId, doc);
		}
	}

	/**
	 * @method forgetDoc
	 * @param {String} docId
	 * @public
	 */
	forgetDoc(docId) {
		this.docs.delete(docId);
	}

	/**
	 * @method docIds
	 * @returns {Array<String>} The docs the watch has read
	 * @public
	 */
	docIds() {
		return [...this.docs.keys()];
	}

	/**
	 * @method wantsActivity
	 * @param {String} docId
	 * @returns {Boolean} Whether the watch is told of the doc's activity
	 * @public
	 */
	wantsActivity(docId) {
		return this.open && PROACTIVE_MODES.has(this.docs.get(docId)?.aiMode);
	}

	/**
	 * @method notify
	 * @param {{docId: String, by: Array<String>, at: String}} activity
	 * @public
	 */
	notify({ docId, by, at }) {
		if (!this.wantsActivity(docId)) {
			return;
		}
		const { projectId, aiMode } = this.docs.get(docId);
		this.send(activityFrame({ docId, projectId, aiMode, by, at }));
	}

	/**
	 * This function ends the watch when the server stops.
	 *
	 * @method shutdown
	 * @public
	 */
	shutdown() {
		this.end('disconnected', CLOSE_EVENTS.shutdown);
	}

	/**
	 * @method receive
	 * @param {Buffer} data
	 * @param {Boolean} isBinary
	 * @private
	 */
	receive(data, isBinary) {
		if (!this.open) {
			return;
		}
		if (isBinary) {
			this.send(errorFrame(null, new IntentError('bad_message', 'Frames must be JSON text')));
			this.end('bad_message', CLOSE_EVENTS.binaryFrame);
			return;
		}
		if (data.length > this.maxFrameBytes) {
			this.send(errorFrame(null, new IntentError('too_large', 'Frame over maxFrameBytes')));
			this.end('too_large', CLOSE_EVENTS.frameTooLarge);
			return;
		}
		const ref = refOf(data);
		const { allowed, retryAfterMs, close } = this.limiter.take();
		if (allowed) {
			this.send(errorFrame(ref, new IntentError('forbidden', 'A watch accepts no messages')));
			return;
		}
		this.send(errorFrame(ref, new IntentError('rate_limited', 'Over the message rate', { retryAfterMs })));
		if (close) {
			this.end('rate_limited', CLOSE_EVENTS.rateLimited);
		}
	}

	/**
	 * @method end
	 * @param {String} reason The `stopped` reason
	 * @param {{code: Number, reason: String}} closeEvent
	 * @private
	 */
	end(reason, closeEvent) {
		if (!this.open) {
			return;
		}
		this.send(stoppedFrame(reason));
		if (this.socket.readyState === this.socket.OPEN || this.socket.readyState === this.socket.CONNECTING) {
			this.socket.close(closeEvent.code, closeEvent.reason);
		}
		this.finish();
	}

	/**
	 * @method finish
	 * @private
	 */
	finish() {
		if (!this.open) {
			return;
		}
		this.open = false;
		this.docs.clear();
		this.reads.clear();
		this.logger.log(`collab: watch ${this.id} ended`);
		this.onEnd(this);
	}

	/**
	 * @method send
	 * @param {String} frame JSON
	 * @private
	 */
	send(frame) {
		if (this.socket.readyState === this.socket.OPEN) {
			this.socket.send(frame);
		}
	}
}

/**
 * @method refOf
 * @param {Buffer} data
 * @returns {String|null} The frame's `ref`, when it is JSON with a usable one
 * @private
 */
function refOf(data) {
	try {
		const { ref } = JSON.parse(data.toString('utf8')) ?? {};
		return typeof ref === 'string' && ref !== '' && ref.length <= MAX_REF_LENGTH ? ref : null;
	} catch {
		return null;
	}
}

module.exports = { WatchSession, PROACTIVE_MODES };
