/**
 * Why an API content write was refused (ADR D-041). The HTTP handler turns
 * the code into a status; `reason` is a short text for the caller and never
 * holds the content or a token.
 */
class WriteRefused extends Error {
	/**
	 * @param {String} code `unauthorized`, `forbidden`, `not_found`, `doc_locked`, `schema_version`,
	 *   `invalid_content`, `conflict`, `suggestion_refused`, `gaia_unavailable`, `checkpoint_failed` or `not_saved`
	 * @param {String} [reason]
	 */
	constructor(code, reason) {
		super(`content write refused: ${code}`);
		this.name = 'WriteRefused';
		this.code = code;
		this.reason = reason;
	}
}

module.exports = { WriteRefused };
