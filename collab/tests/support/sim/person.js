/**
 * A scripted person: one user with a Hocuspocus provider and a Y.Doc, who
 * types, deletes, goes offline and comes back, connects and leaves. Every
 * actor kind (a person today, an agent later) gives the simulation the same
 * small interface: `name`, `ydoc`, `isLive()` and `stop()`.
 */
const Y = require('yjs');
const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');
const { contentOf, typeText, deleteText } = require('./editor');

/** Close code after which the provider must not reconnect on its own (schema too new). */
const SCHEMA_TOO_NEW = 4409;

/**
 * @class Person
 * @public
 */
class Person {
	/**
	 * @param {Object} sim The simulation
	 * @param {String} name Also the person's Gaia token
	 * @param {Object} options
	 * @param {Boolean} options.canWrite Whether Gaia lets the person edit
	 * @param {Number} options.clientId Yjs client id (seeded, so runs replay)
	 */
	constructor(sim, name, { canWrite, clientId }) {
		this.sim = sim;
		this.name = name;
		this.token = name;
		this.canWrite = canWrite;
		this.readOnly = !canWrite;
		this.ydoc = new Y.Doc();
		this.ydoc.clientID = clientId;
		this.endpoint = { offline: false, link: null };
		this.provider = null;
		this.socket = null;
		this.syncs = 0;
		this.received = [];
		this.closeEvents = [];
	}

	/**
	 * Opens the doc and runs the clock until the provider is synced, or the
	 * server closed the connection.
	 *
	 * @method connect
	 * @param {Object} [options]
	 * @param {Boolean} [options.wait] false: return at once, without running the clock
	 * @returns {Promise<Person>}
	 * @public
	 */
	async connect({ wait = true } = {}) {
		if (this.provider) {
			throw new Error(`${this.name} is already connected`);
		}
		const socket = new HocuspocusProviderWebsocket({
			url: 'ws://collab.sim',
			WebSocketPolyfill: this.sim.network.socketClassFor(this.endpoint),
			quiet: true,
			// Seeded runs replay only without the provider's random back-off.
			jitter: false,
			// Runs before the provider's own close handling: stop on 4409, as Prometheus does.
			onClose: ({ event }) => {
				if (event.code === SCHEMA_TOO_NEW) {
					socket.disconnect();
				}
			}
		});
		const syncsBefore = this.syncs;
		const closesBefore = this.closeEvents.length;
		this.socket = socket;
		this.provider = new HocuspocusProvider({
			websocketProvider: socket,
			name: this.sim.documentName,
			token: this.token,
			document: this.ydoc,
			quiet: true,
			onStateless: ({ payload }) => this.receive(JSON.parse(payload)),
			onClose: ({ event }) => this.closeEvents.push({ code: event.code, reason: event.reason }),
			onSynced: () => {
				this.syncs += 1;
			}
		});
		if (wait) {
			await this.sim.until(
				() => this.syncs > syncsBefore || this.closeEvents.length > closesBefore,
				`${this.name} to sync`
			);
		}
		return this;
	}

	/** Keeps a stateless message and follows the server's access changes, as the editor does. */
	receive(message) {
		this.received.push(message);
		if (message.type === 'access') {
			this.readOnly = message.readOnly;
		}
	}

	/**
	 * Types text at an offset of the doc's text (the end when omitted). A
	 * read-only editor refuses it, unless `force` sends it anyway (to show
	 * the server ignores it).
	 *
	 * @method type
	 * @param {String} text `\n` starts a new paragraph
	 * @param {Object} [options] `{at, force}`
	 * @returns {Boolean} Whether the edit was made
	 * @public
	 */
	type(text, { at, force = false } = {}) {
		if (this.readOnly && !force) {
			return false;
		}
		typeText(this.ydoc, text, at);
		return true;
	}

	/**
	 * Deletes the text between two offsets.
	 *
	 * @method delete
	 * @param {Number} from
	 * @param {Number} to
	 * @param {Object} [options] `{force}`, as for `type`
	 * @returns {Boolean} Whether the edit was made
	 * @public
	 */
	delete(from, to, { force = false } = {}) {
		if (this.readOnly && !force) {
			return false;
		}
		deleteText(this.ydoc, from, to);
		return true;
	}

	/**
	 * The network goes away. Frames are held and arrive once back online,
	 * or with `drop` lost, and the connection then breaks.
	 *
	 * @method offline
	 * @param {Object} [options] `{drop}`
	 * @public
	 */
	offline({ drop = false } = {}) {
		this.endpoint.offline = true;
		this.endpoint.link?.goOffline(drop);
	}

	/** @method online @public */
	online() {
		this.endpoint.offline = false;
		this.endpoint.link?.goOnline();
	}

	/**
	 * Leaves the doc (closes the editor). Edits made afterwards stay local
	 * until the next `connect()`.
	 *
	 * @method disconnect
	 * @public
	 */
	disconnect() {
		this.provider?.destroy();
		this.socket?.destroy();
		this.provider = null;
		this.socket = null;
	}

	/** The doc's text as this person sees it: paragraphs joined by `\n`. */
	content() {
		return contentOf(this.ydoc);
	}

	/** The stateless messages received, parsed. */
	messages() {
		return [...this.received];
	}

	/** The close events of this person's connections: `{code, reason}`. */
	closes() {
		return [...this.closeEvents];
	}

	/**
	 * Sends a stateless message to the server.
	 *
	 * @method send
	 * @param {Object} json
	 * @public
	 */
	send(json) {
		if (!this.provider) {
			throw new Error(`${this.name} is not connected`);
		}
		this.provider.sendStateless(JSON.stringify(json));
	}

	/** Whether the person is connected and in sync with the server, so they take part in convergence. */
	isLive() {
		const link = this.endpoint.link;
		return Boolean(this.provider && this.syncs > 0 && link && !link.ended && !link.offline && link.client.readyState === 1);
	}

	/** Ends the person's session at the end of a run. */
	stop() {
		this.disconnect();
	}
}

module.exports = { Person };
