/**
 * Handler of `PUT /api/docs/:docId/content` (ADR D-041): an API client
 * writes Markdown or HTML into a doc with its own Gaia token
 * (`Authorization: Bearer <token>`).
 */
const { reply } = require('./reply');
const { readJson } = require('./read-json');
const { parseWriteRequest } = require('../content-write/write-request');
const { WriteRefused } = require('../content-write/write-refused');

const BEARER_PATTERN = /^Bearer\s+(\S+)\s*$/i;

/** HTTP status of each refusal code. */
const STATUSES = Object.freeze({
	unauthorized: 401,
	forbidden: 403,
	not_found: 404,
	schema_version: 409,
	conflict: 409,
	suggestion_refused: 409,
	invalid_content: 422,
	doc_locked: 423,
	gaia_unavailable: 502,
	checkpoint_failed: 502,
	not_saved: 502
});

/**
 * @method bearerToken
 * @param {String|undefined} header Authorization header
 * @returns {String|null}
 * @private
 */
function bearerToken(header) {
	return BEARER_PATTERN.exec(typeof header === 'string' ? header : '')?.[1] ?? null;
}

/**
 * This function returns the content-write handler.
 *
 * @method createContentWriteHandler
 * @param {Object} options
 * @param {Object} options.writer ContentWriter
 * @param {Number} options.maxBytes Largest body taken, in bytes (COLLAB_MAX_WRITE_BYTES)
 * @returns {Function} Async function(request, response, params) with `params.docId` from the path
 * @public
 */
function createContentWriteHandler({ writer, maxBytes }) {
	return async function contentWrite(request, response, { docId }) {
		const token = bearerToken(request.headers.authorization);
		if (token === null) {
			request.resume();
			return reply(response, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
		}
		const { body, tooLarge } = await readJson(request, maxBytes);
		if (tooLarge) {
			return reply(response, 413, { error: 'too_large', reason: `the body is over ${maxBytes} bytes` }, { Connection: 'close' });
		}
		const { write, error } = parseWriteRequest(body);
		if (error) {
			return reply(response, 400, { error: 'invalid', reason: error });
		}
		try {
			const { checkpointVersionId } = await writer.write({ docId, token, ...write });
			return reply(response, 200, { saved: true, checkpointVersionId });
		} catch (refusal) {
			if (!(refusal instanceof WriteRefused)) {
				throw refusal;
			}
			const answer = { error: refusal.code };
			if (refusal.reason) {
				answer.reason = refusal.reason;
			}
			return reply(response, STATUSES[refusal.code] ?? 500, answer);
		}
	};
}

module.exports = { createContentWriteHandler };
