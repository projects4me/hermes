/**
 * The shape of a `note` message (contract §1.5, step 1 of §1.4): its read
 * set, block, text, quote and severity.
 */
const { IntentError } = require('./intent-messages');
const { isShortString, parseReadSet } = require('./write-checks');

const MAX_NOTE_LENGTH = 2000;
const SEVERITIES = Object.freeze(['info', 'warning']);

/**
 * This function checks the shape of a `note` (step 1).
 *
 * @method parseNote
 * @param {Object} message
 * @returns {{readSet: Array<Object>, blockId: String, text: String, quote: {from: Number, to: Number}|null,
 *   severity: String}}
 * @throws {IntentError} `bad_message`
 * @public
 */
function parseNote(message) {
	const readSet = parseReadSet(message.readSet);
	if (!isShortString(message.blockId)) {
		throw new IntentError('bad_message', 'blockId must be a block id');
	}
	if (typeof message.text !== 'string' || message.text.trim() === '' || message.text.length > MAX_NOTE_LENGTH) {
		throw new IntentError('bad_message', `text must be a string of 1 to ${MAX_NOTE_LENGTH} characters`);
	}
	const quote = message.quote ?? null;
	if (quote !== null && !(quote && typeof quote === 'object' && Number.isSafeInteger(quote.from) && Number.isSafeInteger(quote.to)
		&& quote.from >= 0 && quote.from <= quote.to)) {
		throw new IntentError('bad_message', 'quote must be {from, to} with 0 <= from <= to');
	}
	const severity = message.severity ?? SEVERITIES[0];
	if (!SEVERITIES.includes(severity)) {
		throw new IntentError('bad_message', `severity must be one of ${SEVERITIES.join(', ')}`);
	}
	return { readSet, blockId: message.blockId, text: message.text, quote: quote && { from: quote.from, to: quote.to }, severity };
}

module.exports = { MAX_NOTE_LENGTH, SEVERITIES, parseNote };
