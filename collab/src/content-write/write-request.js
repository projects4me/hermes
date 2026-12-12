/**
 * The body of an API content write (ADR D-041):
 * `{format: "markdown" | "html", content: String, mode: "replace" | "append"}`.
 */
const FORMATS = Object.freeze(['markdown', 'html']);
const MODES = Object.freeze(['replace', 'append']);

/** Largest body taken by default, in bytes (COLLAB_MAX_WRITE_BYTES). */
const DEFAULT_MAX_WRITE_BYTES = 1024 * 1024;

/**
 * This function checks the body and returns the write it asks for.
 *
 * @method parseWriteRequest
 * @param {Object|null} body Parsed JSON body
 * @returns {{write: {format: String, content: String, mode: String}}|{error: String}}
 * @public
 */
function parseWriteRequest(body) {
	if (body === null || typeof body !== 'object') {
		return { error: 'the body must be a JSON object' };
	}
	const { format, content, mode } = body;
	if (!FORMATS.includes(format)) {
		return { error: `format must be one of ${FORMATS.join(', ')}` };
	}
	if (typeof content !== 'string') {
		return { error: 'content must be a string' };
	}
	if (!MODES.includes(mode)) {
		return { error: `mode must be one of ${MODES.join(', ')}` };
	}
	return { write: { format, content, mode } };
}

module.exports = { parseWriteRequest, FORMATS, MODES, DEFAULT_MAX_WRITE_BYTES };
