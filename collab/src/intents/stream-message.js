/**
 * The shape of the `stream.*` messages (contract §1.5 `stream`, §1.4 step 1).
 * Content is only checked to be a list here; agent-content checks it against
 * the schema (step 5).
 */
const { IntentError } = require('./intent-messages');
const { isShortString, parseReadSet } = require('./write-checks');
const { MAX_REASON_LENGTH } = require('./propose-message');

/**
 * @method parseStreamId
 * @param {Object} message
 * @returns {String} The message's `streamId`
 * @throws {IntentError} `bad_message`
 * @public
 */
function parseStreamId(message) {
	if (!isShortString(message.streamId)) {
		throw new IntentError('bad_message', 'streamId must be a string of 1 to 64 characters');
	}
	return message.streamId;
}

/**
 * @method parseStreamStart
 * @param {Object} message
 * @returns {{streamId: String, readSet: Array<Object>, after: String|null, reason: String|null, targets: Array<String>}}
 * @throws {IntentError} `bad_message`
 * @public
 */
function parseStreamStart(message) {
	const streamId = parseStreamId(message);
	const readSet = parseReadSet(message.readSet);
	if (message.after !== null && !isShortString(message.after)) {
		throw new IntentError('bad_message', 'after must be a block id or null');
	}
	const reason = message.reason ?? null;
	if (reason !== null && (typeof reason !== 'string' || reason.length > MAX_REASON_LENGTH)) {
		throw new IntentError('bad_message', `reason must be a string of at most ${MAX_REASON_LENGTH} characters`);
	}
	return { streamId, readSet, after: message.after, reason, targets: message.after === null ? [] : [message.after] };
}

/**
 * @method parseStreamContent
 * @param {Object} message A `stream.update` or `stream.end`
 * @param {Boolean} optional Whether `content` may be left out (`stream.end`)
 * @returns {Array<Object>|undefined} The content, undefined when left out
 * @throws {IntentError} `bad_message`
 * @public
 */
function parseStreamContent(message, optional) {
	if (optional && message.content === undefined) {
		return undefined;
	}
	if (!Array.isArray(message.content)) {
		throw new IntentError('bad_message', 'content must be a list of block nodes');
	}
	return message.content;
}

module.exports = { parseStreamId, parseStreamStart, parseStreamContent };
