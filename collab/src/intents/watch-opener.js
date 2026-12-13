/**
 * Opens a watch from its `watch` frame (contract §1.11): checks the frame,
 * the token with Gaia and the server's watch limit, then starts the watch and
 * hands it to the hub. A refusal is an `error` and a close, as for `hello`.
 */
const { randomBytes } = require('node:crypto');
const { HELLO_CLOSE_CODES, IntentError, errorFrame, parseWatch } = require('./intent-messages');
const { WatchSession } = require('./watch-session');

/**
 * This function refuses a `watch` with an error and the close code of its code.
 *
 * @method refuseWatch
 * @param {WebSocket} socket
 * @param {IntentError} error
 * @param {Object} logger
 * @public
 */
function refuseWatch(socket, error, logger) {
	logger.info(`collab: watch refused (${error.code})`);
	if (socket.readyState === socket.OPEN) {
		socket.send(errorFrame(null, error));
		socket.close(HELLO_CLOSE_CODES[error.code] ?? HELLO_CLOSE_CODES.internal, error.code);
	}
}

/**
 * @class WatchOpener
 * @public
 */
class WatchOpener {
	/**
	 * @param {Object} options
	 * @param {Function} options.checkToken async function(token), rejects with an IntentError (watch-access)
	 * @param {Object} options.hub WatchHub
	 * @param {Number} options.maxWatches COLLAB_WATCH_SESSIONS
	 * @param {Number} options.activityIntervalMs COLLAB_ACTIVITY_INTERVAL_MS
	 * @param {Number} options.maxFrameBytes
	 * @param {Number} options.messagesPerSecond
	 * @param {Object} [options.logger] console-like logger
	 */
	constructor({ checkToken, hub, maxWatches, activityIntervalMs, maxFrameBytes, messagesPerSecond, logger = console }) {
		Object.assign(this, { checkToken, hub, maxWatches, activityIntervalMs, maxFrameBytes, messagesPerSecond, logger });
	}

	/**
	 * This function opens a watch. The token is checked first, so only
	 * watches Gaia accepts take a place under the limit; the limit is checked
	 * and the watch added to the hub without waiting in between.
	 *
	 * @method open
	 * @param {WebSocket} socket
	 * @param {*} message The parsed first frame, of type `watch`
	 * @returns {Promise<void>} Never rejects
	 * @public
	 */
	async open(socket, message) {
		let watch;
		try {
			const { token } = parseWatch(message);
			await this.checkToken(token);
			if (socket.readyState !== socket.OPEN) {
				return;
			}
			if (this.hub.count >= this.maxWatches) {
				throw new IntentError('too_many_sessions', 'Too many watches open');
			}
			watch = new WatchSession({
				socket,
				id: `w_${randomBytes(9).toString('hex')}`,
				token,
				maxFrameBytes: this.maxFrameBytes,
				messagesPerSecond: this.messagesPerSecond,
				onEnd: (ended) => this.hub.remove(ended),
				logger: this.logger
			});
		} catch (error) {
			if (!(error instanceof IntentError)) {
				this.logger.error(`collab: watch not opened (${error.name})`);
			}
			refuseWatch(socket, error instanceof IntentError ? error : new IntentError('internal', 'Unexpected server failure'), this.logger);
			return;
		}
		watch.start(this.activityIntervalMs);
		await this.hub.add(watch);
	}
}

module.exports = { WatchOpener };
