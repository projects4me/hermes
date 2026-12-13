/**
 * One agent connection on `/intents` (contract §1.1, §1.3, §1.5): waits for
 * `hello`, opens the session, sends `ready` and the first `snapshot`, then
 * answers each message by its `ref` with exactly one `ok` or `error`. The
 * message types live in a handler table, so new types need no change here.
 * An observe session (§1.12) gets the feed only, and answers its messages
 * from a table of its own (every write refused `read_only`).
 *
 * Only types, codes and ids are logged: never a token or a frame.
 */
const {
	HELLO_CLOSE_CODES, CLOSE_EVENTS, IntentError, errorFrame, okFrame, readyFrame, snapshotFrame, stoppedFrame, parseHello
} = require('./intent-messages');

const { ChangeFeed } = require('./change-feed');
const { DecisionWatcher } = require('./decision-watcher');
const { SEND_ONLY } = require('./decision-reporter');
const { MessageLimiter } = require('./message-limiter');

const MAX_REF_LENGTH = 100;
const STATES = Object.freeze({ hello: 'hello', opening: 'opening', ready: 'ready', closed: 'closed' });

/**
 * @class IntentSession
 * @public
 */
class IntentSession {
	/**
	 * @param {Object} options
	 * @param {WebSocket} options.socket The upgraded `ws` socket
	 * @param {Object} options.opener SessionOpener
	 * @param {Map<String, Function>} options.handlers Message type → handler({session, document, message, control, work}) → ok
	 *   fields; a handler that answers later calls `control.defer()` and replies through what it returns
	 * @param {Map<String, Function>} [options.observeHandlers] The handler table of an observe session (§1.12);
	 *   by default it answers every type `bad_message`
	 * @param {Function} options.view function(Y.Doc) → `{blocks, suggestions, notes}` (doc-view)
	 * @param {Object} options.limits The `limits` of `ready`
	 * @param {{intervalMs: Number, bufferBytes: Number}} options.feed Change feed timing and backpressure (§1.7)
	 * @param {Number} options.maxFrameBytes Largest frame accepted
	 * @param {Number} options.messagesPerSecond Message rate of the session (message-limiter)
	 * @param {Number} options.helloTimeoutMs Time allowed for `hello`
	 * @param {Function} options.createWork function({record, document, send}) → the session's leases and streams
	 *   (session-work)
	 * @param {Function} options.onEnd function(record, reason), once, when an opened session ends
	 * @param {Object} [options.decisions] DecisionReporter: where the session's suggestion outcomes go (§2.3);
	 *   by default only to the agent
	 * @param {Function} [options.onWatch] function(socket, message): takes over the connection when its first
	 *   frame is a `watch` (§1.11); without it a `watch` is refused like any frame other than `hello`
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ socket, opener, handlers, observeHandlers = new Map(), view, limits, feed, maxFrameBytes, messagesPerSecond, helloTimeoutMs, createWork, onEnd, decisions = SEND_ONLY, onWatch = null, now = Date.now, logger = console }) {
		Object.assign(this, { socket, opener, handlers, observeHandlers, view, limits, feed, maxFrameBytes, helloTimeoutMs, createWork, onEnd, decisions, onWatch, logger });
		this.limiter = new MessageLimiter({ perSecond: messagesPerSecond, now });
		this.credentials = null;
		this.state = STATES.hello;
		this.record = null;
		this.document = null;
		this.seq = 0;
		this.refs = new Set();
		this.queue = Promise.resolve();
		this.timer = null;
		this.watchers = [];
		this.work = null;
	}

	/**
	 * This function starts listening to the socket and the `hello` timer.
	 *
	 * @method start
	 * @public
	 */
	start() {
		this.timer = setTimeout(() => this.refuse(new IntentError('unauthenticated', 'No hello in time'), 'hello timeout'), this.helloTimeoutMs);
		this.socket.on('message', (data, isBinary) => this.receive(data, isBinary));
		this.socket.on('close', () => this.finish('disconnected'));
		// A socket error is followed by close; without a listener ws would throw it.
		this.socket.on('error', () => {});
	}

	/**
	 * This function ends the session when the server stops.
	 *
	 * @method shutdown
	 * @public
	 */
	shutdown() {
		this.close(CLOSE_EVENTS.shutdown);
		this.finish('disconnected');
	}

	/**
	 * @method receive
	 * @param {Buffer} data
	 * @param {Boolean} isBinary
	 * @private
	 */
	receive(data, isBinary) {
		if (this.state === STATES.closed) {
			return;
		}
		if (isBinary) {
			this.fail(new IntentError('bad_message', 'Frames must be JSON text'), CLOSE_EVENTS.binaryFrame);
			return;
		}
		if (data.length > this.maxFrameBytes) {
			this.fail(new IntentError('too_large', 'Frame over maxFrameBytes'), CLOSE_EVENTS.frameTooLarge);
			return;
		}
		const message = parseJson(data);
		if (this.state === STATES.hello && message?.type === 'watch' && this.onWatch !== null) {
			// No session opens on this connection: the watch takes it over.
			clearTimeout(this.timer);
			this.state = STATES.closed;
			this.onWatch(this.socket, message);
		} else if (this.state === STATES.hello) {
			this.hello(message).catch((error) => {
				this.logger.error(`collab: agent session not opened (${error.name}: ${error.message})`);
				this.refuse(new IntentError('internal', 'Unexpected server failure'));
				this.release('failed');
			});
		} else if (this.state === STATES.opening) {
			this.refuse(new IntentError('bad_message', 'Wait for ready before sending'));
		} else if (this.admit(message)) {
			this.queue = this.queue.then(() => this.dispatch(message)).catch((error) => {
				this.logger.error(`collab: agent message not answered (${error.name})`);
			});
		}
	}

	/**
	 * This function takes a token of the session's message rate for a frame.
	 * A refused frame is answered `rate_limited` with `details.retryAfterMs`
	 * (its ref stays unused, so the agent can send it again); refusals that go
	 * on for 10 s close the session.
	 *
	 * @method admit
	 * @param {*} message Parsed frame, undefined when not JSON
	 * @returns {Boolean} Whether the frame is to be answered
	 * @private
	 */
	admit(message) {
		const { allowed, retryAfterMs, close } = this.limiter.take();
		if (allowed) {
			return true;
		}
		const ref = typeof message?.ref === 'string' && message.ref !== '' && message.ref.length <= MAX_REF_LENGTH ? message.ref : null;
		this.send(errorFrame(ref, new IntentError('rate_limited', 'Over the message rate', { retryAfterMs })));
		if (close) {
			this.logger.info(`collab: agent session ${this.record?.id} closed (rate_limited)`);
			this.work?.end();
			this.close(CLOSE_EVENTS.rateLimited);
			this.finish('rate_limited');
		}
		return false;
	}

	/**
	 * This function ends the session because its access, its doc or its
	 * request is gone (§1.2 "While connected"): `stopped`, then close.
	 *
	 * @method stopAccess
	 * @param {String} reason `access_lost`, `locked`, `deleted`, `request_closed` or `ai_mode`
	 * @public
	 */
	stopAccess(reason) {
		if (this.state === STATES.ready) {
			this.end(reason, reason === 'deleted' ? CLOSE_EVENTS.stopped : CLOSE_EVENTS.accessEnded);
		}
	}

	/**
	 * This function ends the session because its document was unloaded
	 * (§1.2 "While connected"): `stopped` with `unloaded`, then close 1000.
	 * The agent opens a new session on the doc loaded again.
	 *
	 * @method stopUnloaded
	 * @public
	 */
	stopUnloaded() {
		if (this.state === STATES.ready) {
			this.end('unloaded');
		}
	}

	/**
	 * @method isOn
	 * @param {Y.Doc} [document]
	 * @returns {Boolean} Whether the session reads and writes that document object
	 * @public
	 */
	isOn(document) {
		return document !== undefined && this.document === document;
	}

	/**
	 * @method isObserving
	 * @returns {Boolean} Whether the session is an open observe session (§1.12)
	 * @public
	 */
	isObserving() {
		return this.state === STATES.ready && this.isObserver();
	}

	/**
	 * This function ends the session's open streams when the last person with
	 * write access left (§1.2 "While connected"). The session stays open,
	 * read-only: its write handlers refuse `no_writer` until a writer returns.
	 *
	 * @method pauseWrites
	 * @public
	 */
	pauseWrites() {
		if (this.state === STATES.ready) {
			this.work?.endStreams();
		}
	}

	/**
	 * @method isOpenOn
	 * @param {String} documentName
	 * @returns {Boolean} Whether the session is open on the doc
	 * @public
	 */
	isOpenOn(documentName) {
		return this.state === STATES.ready && this.record?.documentName === documentName;
	}

	/**
	 * This function opens the session from its `hello`, or refuses it.
	 *
	 * @method hello
	 * @param {*} message Parsed frame, undefined when not JSON
	 * @returns {Promise<void>}
	 * @private
	 */
	async hello(message) {
		clearTimeout(this.timer);
		this.state = STATES.opening;
		let opened;
		try {
			const hello = parseHello(message);
			opened = await this.opener.open(hello);
			// Kept for the access re-check (§1.2); never logged.
			this.credentials = { token: hello.token, docId: hello.docId, requestId: hello.requestId, observe: hello.observe };
		} catch (error) {
			if (!(error instanceof IntentError)) {
				this.logger.error(`collab: agent session not opened (${error.name}: ${error.message})`);
			}
			this.refuse(error instanceof IntentError ? error : new IntentError('internal', 'Unexpected server failure'));
			return;
		}
		this.record = opened.record;
		this.document = opened.document;
		if (this.state === STATES.closed) {
			// The agent left while the session was being opened.
			this.release('disconnected');
			return;
		}
		// Built before ready is sent: a doc the view cannot read refuses the session (internal).
		const view = this.view(this.document);
		const snapshot = snapshotFrame(this.seq, view);
		this.state = STATES.ready;
		this.seq++;
		this.send(readyFrame({
			sessionId: this.record.id,
			actedFor: this.record.actedFor,
			checkpointVersionId: opened.checkpointVersionId,
			limits: this.limits,
			observe: this.isObserver()
		}));
		this.send(snapshot);
		this.startFeed(view);
		const purpose = this.isObserver() ? 'observe' : `request ${this.record.requestId}`;
		this.logger.info(`collab: agent session ${this.record.id} on ${this.record.documentName} ready (${purpose})`);
	}

	/**
	 * @method isObserver
	 * @returns {Boolean} Whether the session is a read-only observe session (§1.12)
	 * @private
	 */
	isObserver() {
		return this.record?.observe === true;
	}

	/**
	 * This function starts the change feed and the decision watcher of the session (§1.7), and its leases and
	 * streams (§1.5, §1.6). An observe session writes nothing, so it gets the change feed only.
	 *
	 * @method startFeed
	 * @param {Object} view The view sent in the first `snapshot`
	 * @private
	 */
	startFeed(view) {
		const send = (frame) => this.send(frame);
		const record = this.record;
		const report = (decision) => this.decisions.report({ record, send, decision });
		const feed = new ChangeFeed({
			document: this.document,
			sessionId: this.record.id,
			view: this.view,
			send,
			takeSeq: () => this.seq++,
			bufferedBytes: () => this.socket.bufferedAmount ?? 0,
			intervalMs: this.feed.intervalMs,
			bufferBytes: this.feed.bufferBytes,
			logger: this.logger
		});
		this.watchers = [feed];
		feed.start(view);
		if (this.isObserver()) {
			return;
		}
		const decisions = new DecisionWatcher({ document: this.document, record, report, logger: this.logger });
		this.watchers.push(decisions);
		decisions.start();
		this.work = this.createWork({ record: this.record, document: this.document, send });
		this.work.start();
	}

	/**
	 * This function answers one message of an open session.
	 *
	 * @method dispatch
	 * @param {*} message Parsed frame, undefined when not JSON
	 * @returns {Promise<void>}
	 * @private
	 */
	async dispatch(message) {
		if (this.state !== STATES.ready) {
			return;
		}
		const ref = typeof message?.ref === 'string' && message.ref !== '' && message.ref.length <= MAX_REF_LENGTH ? message.ref : null;
		const handlers = this.isObserver() ? this.observeHandlers : this.handlers;
		const handler = typeof message?.type === 'string' ? handlers.get(message.type) : undefined;
		let problem = null;
		if (message === null || typeof message !== 'object') {
			problem = 'Frames must be JSON objects';
		} else if (ref === null) {
			problem = `ref must be a string of 1 to ${MAX_REF_LENGTH} characters`;
		} else if (this.refs.has(ref)) {
			problem = 'ref was used before in this session';
		} else if (!handler) {
			problem = 'Unknown message type';
		}
		// A ref is used once it was answered, whatever the answer.
		if (ref !== null) {
			this.refs.add(ref);
		}
		if (problem !== null) {
			this.send(errorFrame(ref, new IntentError('bad_message', problem)));
			return;
		}
		const session = this.record;
		let endReason = null;
		let deferred = false;
		const reply = this.replyOnce(ref);
		const control = {
			endAfterReply: (reason) => { endReason = reason; },
			defer: () => {
				deferred = true;
				return reply;
			}
		};
		try {
			const fields = await handler({ session, document: this.document, message, control, work: this.work });
			if (!deferred) {
				reply.ok(fields);
			}
		} catch (error) {
			if (!(error instanceof IntentError)) {
				this.logger.error(`collab: agent session ${session.id} ${message.type} failed (${error.message})`);
			}
			reply.error(error instanceof IntentError ? error : new IntentError('internal', 'Unexpected server failure'));
			return;
		}
		if (endReason !== null && this.state === STATES.ready) {
			this.end(endReason);
		}
	}

	/**
	 * This function returns the answer of one message: exactly one `ok` or
	 * `error`, whichever is sent first.
	 *
	 * @method replyOnce
	 * @param {String} ref
	 * @returns {{ok: Function, error: Function}} ok(fields), error(IntentError)
	 * @private
	 */
	replyOnce(ref) {
		let sent = false;
		const once = (frame) => {
			if (!sent) {
				sent = true;
				this.send(frame);
			}
		};
		return { ok: (fields) => once(okFrame(ref, fields)), error: (error) => once(errorFrame(ref, error)) };
	}

	/**
	 * This function ends an open session from the server side: the session's
	 * streams are removed and its leases end (`lease.ended`), then `stopped`
	 * and close 1000.
	 *
	 * @method end
	 * @param {String} reason Reason of `stopped`
	 * @param {{code: Number, reason: String}} [closeEvent]
	 * @private
	 */
	end(reason, closeEvent = CLOSE_EVENTS.stopped) {
		this.endWork();
		this.send(stoppedFrame(reason));
		this.close(closeEvent);
		this.finish(reason);
	}

	/**
	 * This function ends the session's leases and streams, then stops its
	 * watchers: the decision watcher sees the streams removed (`expired`) and
	 * reports the accepts it still holds, before any `stopped`.
	 *
	 * @method endWork
	 * @private
	 */
	endWork() {
		this.work?.end();
		this.work = null;
		this.watchers.forEach((watcher) => watcher.stop());
		this.watchers = [];
	}

	/**
	 * This function refuses the `hello` (or a frame before `ready`) with an
	 * error and the close code of its code.
	 *
	 * @method refuse
	 * @param {IntentError} error
	 * @param {String} [closeReason]
	 * @private
	 */
	refuse(error, closeReason = error.code) {
		if (this.state === STATES.closed) {
			return;
		}
		this.logger.info(`collab: agent hello refused (${error.code})`);
		this.send(errorFrame(null, error));
		this.close({ code: HELLO_CLOSE_CODES[error.code] ?? HELLO_CLOSE_CODES.internal, reason: closeReason });
		this.finish('refused');
	}

	/**
	 * This function ends the connection on a frame the protocol refuses at any time.
	 *
	 * @method fail
	 * @param {IntentError} error
	 * @param {{code: Number, reason: String}} closeEvent
	 * @private
	 */
	fail(error, closeEvent) {
		this.logger.info(`collab: agent connection closed (${error.code})`);
		this.send(errorFrame(null, error));
		this.close(closeEvent);
		this.finish(error.code);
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

	/**
	 * @method close
	 * @param {{code: Number, reason: String}} closeEvent
	 * @private
	 */
	close({ code, reason }) {
		if (this.socket.readyState === this.socket.OPEN || this.socket.readyState === this.socket.CONNECTING) {
			this.socket.close(code, reason);
		}
	}

	/**
	 * This function marks the connection closed and releases an open session once.
	 *
	 * @method finish
	 * @param {String} reason
	 * @private
	 */
	finish(reason) {
		if (this.state === STATES.closed) {
			return;
		}
		clearTimeout(this.timer);
		this.state = STATES.closed;
		this.release(reason);
	}

	/**
	 * @method release
	 * @param {String} reason
	 * @private
	 */
	release(reason) {
		if (this.record === null) {
			return;
		}
		const record = this.record;
		this.endWork();
		this.work = null;
		this.record = null;
		this.document = null;
		this.logger.info(`collab: agent session ${record.id} on ${record.documentName} ended (${reason})`);
		this.onEnd(record, reason);
	}
}

/**
 * @method parseJson
 * @param {Buffer} data
 * @returns {*} The parsed frame, undefined when it is not JSON
 * @private
 */
function parseJson(data) {
	try {
		return JSON.parse(data.toString('utf8'));
	} catch {
		return undefined;
	}
}

module.exports = { IntentSession };
