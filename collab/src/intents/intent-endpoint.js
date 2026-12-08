/**
 * The `/intents` WebSocket path on the collab port (contract §1.1), beside
 * the Hocuspocus document path. It refuses any request with an `Origin`
 * header, so a browser can never open an agent session, and hands each
 * upgraded socket to an IntentSession.
 */
const { refuseUpgrade } = require('../origin-policy');
const { IntentSession } = require('./intent-session');

const INTENTS_PATH = '/intents';
const { DEFAULT_HELLO_TIMEOUT_MS } = require('./agent-limits');

/** The `stopped` reason of each refusal a re-check can end a session with (§1.2, §1.9). */
const STOP_REASONS = Object.freeze({
	unauthenticated: 'access_lost',
	forbidden: 'access_lost',
	doc_locked: 'locked',
	request_mismatch: 'request_closed',
	ai_mode: 'ai_mode'
});

/** Time between two re-checks of the observe sessions (§1.12), for the mode changes Gaia does not report. */
const DEFAULT_OBSERVE_REFRESH_MS = 300000;

/**
 * This function tells whether an upgrade request is for `/intents`.
 *
 * @method isIntentsRequest
 * @param {IncomingMessage} request
 * @returns {Boolean}
 * @public
 */
function isIntentsRequest(request) {
	try {
		return new URL(request.url, 'http://collab').pathname === INTENTS_PATH;
	} catch {
		return false;
	}
}

/**
 * @class IntentEndpoint
 * @public
 */
class IntentEndpoint {
	/**
	 * @param {Object} options
	 * @param {Object} options.opener SessionOpener
	 * @param {Object} options.registry SessionRegistry, released when a session ends
	 * @param {Map<String, Function>} options.handlers Message type → handler
	 * @param {Map<String, Function>} [options.observeHandlers] Message type → handler of observe sessions (§1.12)
	 * @param {Function} options.view function(Y.Doc) → the doc view of a `snapshot`
	 * @param {Object} options.limits The `limits` of `ready`
	 * @param {{intervalMs: Number, bufferBytes: Number}} options.feed COLLAB_FEED_INTERVAL_MS, COLLAB_FEED_BUFFER_BYTES
	 * @param {Number} options.maxFrameBytes
	 * @param {Number} options.messagesPerSecond
	 * @param {Function} options.checkAccess async function({token, docId, requestId, observe}), rejects with the
	 *   IntentError of §1.2 steps 1 to 3 (createHelloCheck), or of §1.12 for an observe session (createObserveCheck)
	 * @param {Function} options.createWork function({record, document, send}) → a session's leases and streams
	 * @param {Object} [options.decisions] DecisionReporter of the sessions' suggestion outcomes
	 * @param {Number} [options.helloTimeoutMs]
	 * @param {Number} [options.observeRefreshMs] Time between two re-checks of the observe sessions
	 * @param {Function} [options.onWatch] function(socket, message): opens a watch whose first frame is `watch`
	 *   (§1.11, WatchOpener)
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ opener, registry, handlers, observeHandlers, view, limits, feed, maxFrameBytes, messagesPerSecond, checkAccess, createWork, decisions, helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS, observeRefreshMs = DEFAULT_OBSERVE_REFRESH_MS, onWatch = null, logger = console }) {
		Object.assign(this, { opener, registry, handlers, observeHandlers, view, limits, feed, maxFrameBytes, messagesPerSecond, checkAccess, createWork, decisions, helloTimeoutMs, observeRefreshMs, onWatch, logger });
		this.sessions = new Set();
		this.webSocketServer = null;
		this.refreshTimer = null;
		this.refreshing = null;
	}

	/**
	 * This function upgrades an `/intents` request, or refuses it with 403 when
	 * it carries an `Origin` header. The upgrade goes through a WebSocket server
	 * of its own, of the class Hocuspocus uses (so no dependency is added), whose
	 * `maxPayload` drops frames far over `maxFrameBytes` before they are buffered.
	 *
	 * @method upgrade
	 * @param {IncomingMessage} request
	 * @param {Socket} socket
	 * @param {Buffer} head
	 * @param {WebSocketServer} hocuspocusServer The Hocuspocus WebSocket server, for its class
	 * @public
	 */
	upgrade(request, socket, head, hocuspocusServer) {
		if (request.headers.origin !== undefined) {
			refuseUpgrade(socket);
			return;
		}
		this.webSocketServer ??= new hocuspocusServer.constructor({ noServer: true, maxPayload: this.maxFrameBytes * 2 });
		this.webSocketServer.handleUpgrade(request, socket, head, (ws) => this.accept(ws));
	}

	/**
	 * @method accept
	 * @param {WebSocket} ws
	 * @private
	 */
	accept(ws) {
		const session = new IntentSession({
			socket: ws,
			opener: this.opener,
			handlers: this.handlers,
			observeHandlers: this.observeHandlers,
			view: this.view,
			limits: this.limits,
			feed: this.feed,
			maxFrameBytes: this.maxFrameBytes,
			messagesPerSecond: this.messagesPerSecond,
			helloTimeoutMs: this.helloTimeoutMs,
			createWork: this.createWork,
			decisions: this.decisions,
			onWatch: this.onWatch,
			logger: this.logger,
			onEnd: (record) => this.registry.release(record)
		});
		this.sessions.add(session);
		ws.on('close', () => this.sessions.delete(session));
		session.start();
		this.startRefresh();
	}

	/**
	 * This function starts the periodic re-check of the observe sessions
	 * (§1.12), once: Gaia does not report a change of `aiMode`, so a session on
	 * a doc whose mode left `mine` and `everywhere` ends at the latest here.
	 *
	 * @method startRefresh
	 * @private
	 */
	startRefresh() {
		if (this.refreshTimer !== null) {
			return;
		}
		this.refreshTimer = setInterval(() => {
			// A tick whose Gaia calls outlast the interval is not overlapped by the next.
			if (this.refreshing !== null) {
				return;
			}
			this.refreshing = this.refreshObservers()
				.catch((error) => {
					this.logger.error(`collab: observe sessions not re-checked (${error?.name})`);
				})
				.finally(() => {
					this.refreshing = null;
				});
		}, this.observeRefreshMs);
		this.refreshTimer.unref?.();
	}

	/**
	 * This function re-checks every open observe session with its own token
	 * (§1.12). A check Gaia cannot answer keeps the session.
	 *
	 * @method refreshObservers
	 * @returns {Promise<void>}
	 * @public
	 */
	async refreshObservers() {
		const open = [...this.sessions].filter((session) => session.isObserving());
		await Promise.all(open.map(async (session) => {
			const stop = await this.stopReason(session, 'refresh');
			if (stop !== null) {
				session.stopAccess(stop);
			}
		}));
	}

	/**
	 * This function ends the agent sessions on a doc that lost their access.
	 * Each is checked with its own token (§1.2 steps 1 to 3); a doc Gaia reports
	 * deleted ends them without asking. A check that fails for another reason
	 * (Gaia unreachable) ends the session only when the doc is locked or its
	 * access changed.
	 *
	 * @method recheck
	 * @param {String} documentName
	 * @param {String} reason locked, unlocked, deleted or access
	 * @returns {Promise<void>}
	 * @public
	 */
	async recheck(documentName, reason) {
		const open = [...this.sessions].filter((session) => session.isOpenOn(documentName));
		await Promise.all(open.map(async (session) => {
			const stop = await this.stopReason(session, reason);
			if (stop !== null) {
				session.stopAccess(stop);
			}
		}));
	}

	/**
	 * @method stopReason
	 * @param {IntentSession} session
	 * @param {String} reason Reason of the re-check: locked, unlocked, deleted, access, or refresh (observe sessions)
	 * @returns {Promise<String|null>} The `stopped` reason, null to keep the session
	 * @private
	 */
	async stopReason(session, reason) {
		if (reason === 'deleted') {
			return 'deleted';
		}
		try {
			await this.checkAccess(session.credentials);
			return null;
		} catch (error) {
			if (Object.hasOwn(STOP_REASONS, error?.code)) {
				return STOP_REASONS[error.code];
			}
			this.logger.error(`collab: agent session access not re-checked (${error?.name})`);
			return { locked: 'locked', access: 'access_lost' }[reason] ?? null;
		}
	}

	/**
	 * This function ends the open streams of the sessions on a doc, after its
	 * last person with write access left.
	 *
	 * @method pauseWrites
	 * @param {String} documentName
	 * @public
	 */
	pauseWrites(documentName) {
		this.sessions.forEach((session) => session.isOpenOn(documentName) && session.pauseWrites());
	}

	/**
	 * This function ends the agent sessions on a doc that Hocuspocus unloaded
	 * (§1.2 "While connected"): each one still on the unloaded document gets
	 * `stopped` with `unloaded`, so nothing writes to that document again. A
	 * session on the document still loaded (the unload was called off) stays.
	 *
	 * @method unloaded
	 * @param {String} documentName
	 * @param {Y.Doc} [loaded] The document loaded under that name now, if any
	 * @public
	 */
	unloaded(documentName, loaded) {
		this.sessions.forEach((session) => {
			if (!session.isOpenOn(documentName) || session.isOn(loaded)) {
				return;
			}
			try {
				session.stopUnloaded();
			} catch (error) {
				this.logger.error(`collab: agent session on an unloaded doc not ended (${error?.name})`);
			}
		});
	}

	/**
	 * This function ends every agent connection, when the server stops.
	 *
	 * @method closeAll
	 * @public
	 */
	closeAll() {
		clearInterval(this.refreshTimer);
		this.refreshTimer = null;
		for (const session of this.sessions) {
			session.shutdown();
		}
		this.sessions.clear();
		this.webSocketServer?.close();
	}
}

module.exports = { IntentEndpoint, isIntentsRequest, INTENTS_PATH };
