/**
 * The simulation's Gaia: the collab tests' stub Gaia answered in process.
 * The server's `fetch` calls to the stub's origin are routed to it after a
 * seeded delay on the fake clock; any other URL goes to the real fetch.
 * Locking and deleting a doc also make Gaia's internal access call to the
 * collab server, as Gaia does.
 */
const Y = require('yjs');
const { createStubGaia, WRITER, READER } = require('../stub-gaia');
const { contentOf } = require('./editor');

const GAIA_URL = 'http://gaia.sim';

/**
 * @class SimGaia
 * @public
 */
class SimGaia {
	/**
	 * @param {Object} options
	 * @param {Clock} options.clock
	 * @param {Object} options.random Seeded random source
	 * @param {Number[]} options.latencyMs `[min, max]` delay of one Gaia answer
	 * @param {Function} options.notify function(docId, reason) → Promise<Number>: the internal access call
	 */
	constructor({ clock, random, latencyMs, notify }) {
		this.clock = clock;
		this.random = random;
		this.latencyMs = latencyMs;
		this.notify = notify;
		this.stub = createStubGaia();
		this.url = GAIA_URL;
		this.realFetch = null;
	}

	/** Routes the stub's origin to the stub. */
	install() {
		this.realFetch = globalThis.fetch;
		globalThis.fetch = (input, init) => this.fetch(input, init);
	}

	uninstall() {
		if (this.realFetch) {
			globalThis.fetch = this.realFetch;
			this.realFetch = null;
		}
	}

	async fetch(input, init = {}) {
		const url = String(input?.url ?? input);
		if (!url.startsWith(GAIA_URL)) {
			return this.realFetch(input, init);
		}
		this.clock.touch();
		await new Promise((resolve) => setTimeout(resolve, this.random.int(this.latencyMs[0], this.latencyMs[1])));
		const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([name, value]) => [name.toLowerCase(), value]));
		const { status, body } = this.stub.respond({
			method: init.method || 'GET',
			url: url.slice(GAIA_URL.length),
			headers,
			raw: init.body
		});
		this.clock.touch();
		return new Response(body === undefined ? null : JSON.stringify(body), {
			status,
			headers: { 'Content-Type': 'application/json' }
		});
	}

	/** Adds a user whose token is `token`. */
	addUser(token, { canWrite }) {
		this.stub.addUser(token, { id: `user-${token}`, permissions: canWrite ? WRITER : READER });
	}

	addDoc(docId, attributes = {}) {
		this.stub.addDoc(docId, attributes);
	}

	/**
	 * Locks the doc and tells the collab server.
	 *
	 * @method lock
	 * @returns {Promise<Number>} Status of the access call
	 * @public
	 */
	lock(docId) {
		this.stub.lockDoc(docId, true);
		return this.notify(docId, 'locked');
	}

	/** Unlocks the doc and tells the collab server. */
	unlock(docId) {
		this.stub.lockDoc(docId, false);
		return this.notify(docId, 'unlocked');
	}

	/**
	 * Deletes the doc and tells the collab server.
	 *
	 * @method delete
	 * @returns {Promise<Number>} Status of the access call
	 * @public
	 */
	delete(docId) {
		this.stub.deleteDoc(docId);
		return this.notify(docId, 'deleted');
	}

	/** The doc's Doccontent attributes as Gaia holds them, or null. */
	saved(docId) {
		const row = [...this.stub.contents.values()].find((content) => content.attributes.docId === docId);
		return row ? { ...row.attributes } : null;
	}

	/** The saved Yjs state's text, as `person.content()` gives it, or null. */
	savedContent(docId) {
		const state = this.saved(docId)?.state;
		if (!state) {
			return null;
		}
		const ydoc = new Y.Doc();
		Y.applyUpdate(ydoc, new Uint8Array(Buffer.from(state, 'base64')));
		return contentOf(ydoc);
	}

	/** Doccontent writes (POST and PATCH) Gaia received, in order. */
	writes() {
		return this.stub.writes();
	}

	/** Gaia answers every call with this status (null ends the outage). */
	outage(status) {
		this.stub.outage(status);
	}
}

module.exports = { SimGaia, GAIA_URL };
