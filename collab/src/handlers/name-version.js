/**
 * Handler of `version.name` (contract §3.1): takes a named version of the
 * doc with the requester's token and tells the requester how it went.
 */
const { versionNamedMessage, versionFailedMessage } = require('../client-messages');
const { writeRefusal } = require('./write-refusal');

const MAX_NAME_LENGTH = 200;

/**
 * @method createNameVersionHandler
 * @param {Object} options
 * @param {Object} options.versions VersionStore
 * @param {Function} options.isLocked `(documentName) => Boolean`
 * @param {Function} options.tokenOf `(connection) => String|undefined` The requester's Gaia token
 * @param {Object} [options.logger] console-like logger
 * @returns {Function}
 * @public
 */
function createNameVersionHandler({ versions, isLocked, tokenOf, logger = console }) {
	return async ({ documentName, document, connection, message }) => {
		const reply = (text) => connection.sendStateless(text);
		const name = typeof message.name === 'string' ? message.name.trim() : '';
		if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
			return reply(versionFailedMessage('invalid'));
		}
		const token = tokenOf(connection);
		const refusal = writeRefusal({ connection, token, locked: isLocked(documentName) });
		if (refusal !== null) {
			return reply(versionFailedMessage(refusal));
		}
		try {
			const versionId = await versions.take(documentName, document, { kind: 'named', name, token });
			if (versionId === null) {
				return reply(versionFailedMessage('failed'));
			}
			return reply(versionNamedMessage(versionId));
		} catch (error) {
			logger.error(`collab: ${documentName} named version not saved (${error.message})`);
			return reply(versionFailedMessage('failed'));
		}
	};
}

module.exports = { createNameVersionHandler, MAX_NAME_LENGTH };
