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
	 * @param {Function} options.view function(Y.Doc) → the doc view of a `snapshot`
	 * @param {Object} options.limits The `limits` of `ready`
	 * @param {{intervalMs: Number, bufferBytes: Number}} options.feed COLLAB_FEED_INTERVAL_MS, COLLAB_FEED_BUFFER_BYTES
	 * @param {Number} options.maxFrameBytes
	 * @param {Function} options.createWork function({record, document, send}) → a session's leases and streams
	 * @param {Number} [options.helloTimeoutMs]
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ opener, registry, handlers, view, limits, feed, maxFrameBytes, createWork, helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS, logger = console }) {
		Object.assign(this, { opener, registry, handlers, view, limits, feed, maxFrameBytes, createWork, helloTimeoutMs, logger });
		this.sessions = new Set();
		this.webSocketServer = null;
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
			view: this.view,
			limits: this.limits,
			feed: this.feed,
			maxFrameBytes: this.maxFrameBytes,
			helloTimeoutMs: this.helloTimeoutMs,
			createWork: this.createWork,
			logger: this.logger,
			onEnd: (record) => this.registry.release(record)
		});
		this.sessions.add(session);
		ws.on('close', () => this.sessions.delete(session));
		session.start();
	}

	/**
	 * This function ends every agent connection, when the server stops.
	 *
	 * @method closeAll
	 * @public
	 */
	closeAll() {
		for (const session of this.sessions) {
			session.shutdown();
		}
		this.sessions.clear();
		this.webSocketServer?.close();
	}
}

module.exports = { IntentEndpoint, isIntentsRequest, INTENTS_PATH };
