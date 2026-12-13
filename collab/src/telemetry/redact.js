/**
 * Name words whose values never reach a log line. A key matches when one of
 * its words (split on camelCase, `_`, `-` and `.`) is on the list:
 * accessToken, hermesSecret, api_key and x-hermes-secret match, keyboard and
 * monkey don't. `payload` is dropped too: event payload contents are never
 * logged.
 */
const DENY_LIST = ['key', 'password', 'secret', 'token', 'payload'];
const REDACTED = '[redacted]';
const MAX_DEPTH = 5;

/**
 * This function tells whether a field name is on the redaction deny list.
 *
 * @method isDenied
 * @param {String} name Field name
 * @returns {Boolean} True when the value must be redacted
 * @private
 */
function isDenied(name) {
	const words = String(name)
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.toLowerCase()
		.split(/[^a-z0-9]+/);
	return words.some((word) => DENY_LIST.includes(word));
}

/**
 * This function returns a copy of a log field value with denied keys
 * redacted at any depth and errors reduced to their message.
 *
 * @method redact
 * @param {*} value Field value
 * @param {Number} [depth] Current depth (stops at MAX_DEPTH)
 * @returns {*} JSON-safe copy
 * @public
 */
function redact(value, depth = 0) {
	if (value instanceof Error) {
		return value.message;
	}
	if (value === null || typeof value !== 'object') {
		return value;
	}
	if (depth >= MAX_DEPTH) {
		return '[truncated]';
	}
	if (Array.isArray(value)) {
		return value.map((item) => redact(item, depth + 1));
	}
	const copy = {};
	for (const [name, item] of Object.entries(value)) {
		copy[name] = isDenied(name) ? REDACTED : redact(item, depth + 1);
	}
	return copy;
}

module.exports = { redact, DENY_LIST, REDACTED };
