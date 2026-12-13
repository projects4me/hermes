/**
 * Routes the stateless messages clients send to the server (README, Client
 * messages) to handlers by their `type`. It holds no business logic: it
 * parses, picks the handler and runs the handlers of one doc one after the
 * other.
 */

/**
 * @class StatelessRouter
 * @public
 */
class StatelessRouter {
	/**
	 * @param {Object} options
	 * @param {Object} [options.handlers] Message type to `async ({documentName, document, connection, message})`
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ handlers = {}, logger = console } = {}) {
		this.handlers = new Map(Object.entries(handlers));
		this.logger = logger;
		this.queues = new Map();
	}

	/**
	 * This function handles one payload. Non-JSON payloads, payloads that are
	 * not an object with a string type, and unknown types are ignored; only
	 * the type is logged. A failing handler is logged (message only) and
	 * never stops the next one.
	 *
	 * @method route
	 * @param {Object} context
	 * @param {String} context.documentName
	 * @param {Object} context.document
	 * @param {Object} context.connection
	 * @param {String} context.payload
	 * @returns {Promise<void>} Settles once the handler is done; never rejects
	 * @public
	 */
	route({ documentName, document, connection, payload }) {
		let message;
		try {
			message = JSON.parse(payload);
		} catch (error) {
			return Promise.resolve();
		}
		if (message === null || typeof message !== 'object' || typeof message.type !== 'string') {
			return Promise.resolve();
		}
		const handler = this.handlers.get(message.type);
		if (!handler) {
			this.logger.info(`collab: ${documentName} stateless message of unknown type ${JSON.stringify(message.type.slice(0, 50))} ignored`);
			return Promise.resolve();
		}
		const previous = this.queues.get(documentName) || Promise.resolve();
		const run = previous
			.then(() => handler({ documentName, document, connection, message }))
			.catch((error) => {
				this.logger.error(`collab: ${documentName} ${message.type} handler failed (${error.message})`);
			});
		this.queues.set(documentName, run);
		run.then(() => {
			if (this.queues.get(documentName) === run) {
				this.queues.delete(documentName);
			}
		});
		return run;
	}
}

module.exports = { StatelessRouter };
