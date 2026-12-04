/**
 * A scripted person on a real WebSocket: one user with a Hocuspocus provider
 * and a Y.Doc who types, decides on suggestions and notes, and leaves.
 */
const Y = require('yjs');
const WebSocket = require('ws');
const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');
const { EDITOR_FIELD, BLOCK_ID_ATTRIBUTE, newBlockId } = require('deltos');
const { typeText, deleteText } = require('../../tests/support/sim/editor');
const { decideSuggestion, resolveNote, deleteBlock } = require('./decisions');

const SYNC_TIMEOUT_MS = 10000;

/**
 * @class ScriptedPerson
 * @public
 */
class ScriptedPerson {
	/**
	 * @param {Object} options
	 * @param {String} options.name Also the person's Gaia token
	 * @param {String} options.url The collab server's WebSocket URL
	 * @param {String} options.documentName Hocuspocus document name
	 */
	constructor({ name, url, documentName }) {
		this.name = name;
		this.url = url;
		this.documentName = documentName;
		this.ydoc = new Y.Doc();
		this.provider = null;
		this.socket = null;
	}

	/**
	 * Opens the doc and resolves once the provider is synced.
	 *
	 * @method connect
	 * @returns {Promise<void>}
	 * @throws {Error} When Gaia refuses the person or the sync takes too long
	 * @public
	 */
	connect() {
		if (this.provider) {
			return Promise.resolve();
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`${this.name} did not sync in ${SYNC_TIMEOUT_MS} ms`)), SYNC_TIMEOUT_MS);
			const settle = (callback, value) => {
				clearTimeout(timer);
				callback(value);
			};
			this.socket = new HocuspocusProviderWebsocket({ url: this.url, WebSocketPolyfill: WebSocket, quiet: true });
			this.provider = new HocuspocusProvider({
				websocketProvider: this.socket,
				name: this.documentName,
				token: this.name,
				document: this.ydoc,
				quiet: true,
				onSynced: () => settle(resolve),
				onAuthenticationFailed: ({ reason }) => settle(reject, new Error(`${this.name}: authentication failed (${reason})`))
			});
		});
	}

	/**
	 * Gives every block without an id one, as the Docs editor's normalize step does
	 * (the server does not), so the agent can address the block.
	 *
	 * @method assignBlockIds
	 * @private
	 */
	assignBlockIds() {
		const blocks = this.ydoc.getXmlFragment(EDITOR_FIELD).toArray().filter((node) => node instanceof Y.XmlElement);
		this.ydoc.transact(() => {
			for (const block of blocks) {
				if (!block.getAttribute(BLOCK_ID_ATTRIBUTE)) {
					block.setAttribute(BLOCK_ID_ATTRIBUTE, newBlockId());
				}
			}
		});
	}

	/** Types at an offset of the doc's text (the end by default). */
	type({ text, offset }) {
		const done = typeText(this.ydoc, text, offset);
		this.assignBlockIds();
		return done;
	}

	/** Deletes a range of the doc's text. */
	delete({ from, to }) {
		const done = deleteText(this.ydoc, from, to);
		this.assignBlockIds();
		return done;
	}

	/** Accepts the pending suggestion `suggestion` (id or position). */
	accept({ suggestion }) {
		return decideSuggestion(this.ydoc, suggestion, true);
	}

	/** Rejects the pending suggestion `suggestion` (id or position). */
	reject({ suggestion }) {
		return decideSuggestion(this.ydoc, suggestion, false);
	}

	/** Resolves the note `note` (id or position). */
	resolveNote({ note }) {
		return resolveNote(this.ydoc, note);
	}

	/** Deletes the block `block` (id or position). */
	deleteBlock({ block }) {
		return deleteBlock(this.ydoc, block);
	}

	/** Closes the connection. Later steps of this person are ignored until `connect`. */
	leave() {
		this.provider?.destroy();
		this.socket?.destroy();
		this.provider = null;
		this.socket = null;
	}
}

module.exports = { ScriptedPerson };
