/**
 * The simulation's in-process network: no sockets. Each connection is a
 * Link with two fake WebSocket ends: a `ws`-like one handed to the server
 * (Hocuspocus `handleConnection`) and a browser-like one the provider opens
 * through `WebSocketPolyfill`. Every frame takes a seeded random delay, but
 * frames in one direction arrive in the order they were sent, as on a real
 * WebSocket. A link can go offline: frames are then held (and arrive when it
 * is back) or dropped (and the connection breaks when it is back).
 */
const { EventEmitter } = require('node:events');

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/** Close event of a connection that broke without a close frame. */
const ABNORMAL = { code: 1006, reason: 'connection lost' };

/**
 * One direction of a link: frames queued with their arrival time, delivered
 * in order by one timer for the head of the queue.
 *
 * @class Lane
 * @private
 */
class Lane {
	constructor(link, deliver) {
		this.link = link;
		this.deliver = deliver;
		this.frames = [];
		this.lastAt = 0;
		this.timer = null;
	}

	push(frame) {
		if (this.link.lossy) {
			// Sent while the link drops frames: lost on the spot.
			return;
		}
		const { network } = this.link;
		frame.at = Math.max(network.clock.now() + network.delay(), this.lastAt);
		this.lastAt = frame.at;
		this.frames.push(frame);
		this.schedule();
	}

	/** Gives every held frame a new arrival time, from now, in order. */
	release() {
		this.lastAt = 0;
		const held = this.frames;
		this.frames = [];
		for (const frame of held) {
			this.push(frame);
		}
	}

	drop() {
		this.frames = [];
		this.unschedule();
	}

	unschedule() {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	schedule() {
		if (this.timer || !this.frames.length || this.link.offline) {
			return;
		}
		const wait = Math.max(0, this.frames[0].at - this.link.network.clock.now());
		this.timer = setTimeout(() => {
			this.timer = null;
			const now = this.link.network.clock.now();
			while (this.frames.length && this.frames[0].at <= now && !this.link.offline) {
				this.deliver(this.frames.shift());
			}
			this.schedule();
		}, wait);
	}
}

/**
 * The server's end: the parts of a `ws` WebSocket that Hocuspocus uses.
 *
 * @class ServerSocket
 * @public
 */
class ServerSocket extends EventEmitter {
	constructor(link) {
		super();
		this.link = link;
		this.readyState = OPEN;
		this.binaryType = 'nodebuffer';
	}

	send(data, callback) {
		if (this.readyState === OPEN) {
			this.link.toClient.push({ kind: 'message', data: Uint8Array.from(data) });
		}
		callback?.();
	}

	ping() {
		if (this.readyState === OPEN) {
			this.link.toClient.push({ kind: 'ping' });
		}
	}

	close(code = 1000, reason = '') {
		this.link.closeFrom('server', { code: code ?? 1000, reason: reason ?? '' });
	}

	terminate() {
		this.link.closeFrom('server', ABNORMAL);
	}

	/** Closes this end and tells Hocuspocus, as ws does with code and reason. */
	closed({ code, reason }) {
		if (this.readyState === CLOSED) {
			return;
		}
		this.readyState = CLOSED;
		this.emit('close', code, Buffer.from(reason));
	}
}

/**
 * The provider's end: the parts of a browser WebSocket the Hocuspocus
 * provider uses.
 *
 * @class ClientSocket
 * @public
 */
class ClientSocket {
	constructor(link) {
		this.link = link;
		this.readyState = CONNECTING;
		this.binaryType = 'blob';
		this.listeners = { open: [], message: [], close: [], error: [] };
		this.onopen = null;
		this.onmessage = null;
		this.onclose = null;
		this.onerror = null;
	}

	addEventListener(name, listener) {
		this.listeners[name]?.push(listener);
	}

	removeEventListener(name, listener) {
		const listeners = this.listeners[name];
		if (listeners) {
			this.listeners[name] = listeners.filter((existing) => existing !== listener);
		}
	}

	dispatch(name, event) {
		const handler = this[`on${name}`];
		for (const listener of [...this.listeners[name], ...(handler ? [handler] : [])]) {
			listener(event);
		}
	}

	send(data) {
		if (this.readyState !== OPEN) {
			throw new Error('WebSocket is not open');
		}
		this.link.toServer.push({ kind: 'message', data: Uint8Array.from(data) });
	}

	close(code = 1000, reason = '') {
		this.link.closeFrom('client', { code, reason });
	}

	opened() {
		this.readyState = OPEN;
		this.dispatch('open', { type: 'open' });
	}

	received(data) {
		const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
		this.dispatch('message', { type: 'message', data: buffer });
	}

	closed({ code, reason }, failed = false) {
		if (this.readyState === CLOSED) {
			return;
		}
		this.readyState = CLOSED;
		if (failed) {
			this.dispatch('error', { type: 'error' });
		}
		this.dispatch('close', { type: 'close', code, reason, wasClean: code !== ABNORMAL.code });
	}
}

/**
 * One WebSocket connection between a person and the server.
 *
 * @class Link
 * @public
 */
class Link {
	constructor(network, endpoint) {
		this.network = network;
		this.endpoint = endpoint;
		this.offline = endpoint.offline;
		this.dropping = false;
		this.client = new ClientSocket(this);
		this.server = new ServerSocket(this);
		this.toServer = new Lane(this, (frame) => this.toServerFrame(frame));
		this.toClient = new Lane(this, (frame) => this.toClientFrame(frame));
		this.ended = false;
	}

	/** Opens the connection after one network delay, or fails it when offline. */
	open() {
		setTimeout(() => {
			if (this.ended) {
				return;
			}
			if (this.offline) {
				this.ended = true;
				this.client.closed(ABNORMAL, true);
				return;
			}
			this.network.accept(this.server);
			this.client.opened();
		}, this.network.delay());
	}

	toServerFrame(frame) {
		if (frame.kind === 'message') {
			if (this.server.readyState === OPEN) {
				this.server.emit('message', Buffer.from(frame.data), true);
			}
		} else if (frame.kind === 'pong') {
			this.server.emit('pong');
		} else if (frame.kind === 'close') {
			this.server.closed(frame.event);
		}
	}

	toClientFrame(frame) {
		if (frame.kind === 'message') {
			if (this.client.readyState === OPEN) {
				this.client.received(frame.data);
			}
		} else if (frame.kind === 'ping') {
			if (this.client.readyState === OPEN) {
				this.toServer.push({ kind: 'pong' });
			}
		} else if (frame.kind === 'close') {
			this.client.closed(frame.event);
		}
	}

	/**
	 * One end closes: it is closed at once, and the other end learns it from
	 * a close frame behind the frames already on their way.
	 */
	closeFrom(side, event) {
		if (this.ended) {
			return;
		}
		this.ended = true;
		if (this.client.readyState === CONNECTING) {
			this.client.closed(event, true);
			return;
		}
		const [own, lane] = side === 'server' ? [this.server, this.toClient] : [this.client, this.toServer];
		lane.push({ kind: 'close', event });
		// The closing end gets its own close event asynchronously, as with a real socket.
		setTimeout(() => own.closed(event), 0);
	}

	goOffline(drop) {
		this.offline = true;
		this.dropping = this.dropping || drop;
		this.toServer.unschedule();
		this.toClient.unschedule();
		if (drop) {
			this.toServer.drop();
			this.toClient.drop();
		}
	}

	goOnline() {
		this.offline = false;
		if (this.dropping) {
			// Frames were lost: the connection is broken, and both ends notice.
			this.dropping = false;
			this.ended = true;
			this.toServer.drop();
			this.toClient.drop();
			setTimeout(() => {
				this.server.closed(ABNORMAL);
				this.client.closed(ABNORMAL);
			}, this.network.delay());
			return;
		}
		this.toServer.release();
		this.toClient.release();
	}

	/** Frames sent while offline and still dropping are lost. */
	get lossy() {
		return this.offline && this.dropping;
	}
}

/**
 * The network of one simulation.
 *
 * @class Network
 * @public
 */
class Network {
	/**
	 * @param {Object} options
	 * @param {Clock} options.clock
	 * @param {Object} options.random Seeded random source
	 * @param {Number[]} options.latencyMs `[min, max]` delay of one frame
	 * @param {Function} options.accept function(serverSocket): hands a new connection to the server
	 */
	constructor({ clock, random, latencyMs, accept }) {
		this.clock = clock;
		this.random = random;
		this.latencyMs = latencyMs;
		this.accept = accept;
	}

	/** A seeded random delay for one frame. */
	delay() {
		return this.random.int(this.latencyMs[0], this.latencyMs[1]);
	}

	/**
	 * This function returns a WebSocket class for the provider of one
	 * endpoint (a person): each socket it constructs is a new Link of that
	 * endpoint.
	 *
	 * @method socketClassFor
	 * @param {Object} endpoint `{offline, link}`, updated with the endpoint's current link
	 * @returns {Function}
	 * @public
	 */
	socketClassFor(endpoint) {
		const network = this;
		return function SimWebSocket() {
			const link = new Link(network, endpoint);
			endpoint.link = link;
			link.open();
			return link.client;
		};
	}
}

module.exports = { Network, Link, ABNORMAL };
