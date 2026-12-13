/**
 * W3C Trace Context traceparent: version-traceid-parentid-flags, lowercase
 * hex. Later versions may append fields after the flags.
 */
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

/**
 * This function parses a W3C traceparent header value. Invalid values
 * (wrong shape, version ff, all-zero ids, extra fields on version 00)
 * return null, so the caller just runs without a correlation id.
 *
 * @method parseTraceparent
 * @param {*} value Header value
 * @returns {{version: String, traceId: String, parentId: String, flags: String}|null}
 * @public
 */
function parseTraceparent(value) {
	if (typeof value !== 'string') {
		return null;
	}
	const match = TRACEPARENT.exec(value.trim());
	if (!match) {
		return null;
	}
	const [, version, traceId, parentId, flags, rest] = match;
	if (version === 'ff' || (version === '00' && rest !== undefined)) {
		return null;
	}
	if (traceId === ZERO_TRACE_ID || parentId === ZERO_SPAN_ID) {
		return null;
	}
	return { version, traceId, parentId, flags };
}

/**
 * This function returns a publish's correlation id: the trace id of the
 * traceparent header, else of `meta.traceparent` (run events carry it
 * there), else null. Both values are untrusted and only accepted when they
 * parse as a W3C traceparent.
 *
 * @method correlationIdFromPublish
 * @param {String|undefined} header traceparent request header
 * @param {*} body Request body (not yet validated)
 * @returns {String|null} Trace id
 * @public
 */
function correlationIdFromPublish(header, body) {
	const meta = body && typeof body === 'object' ? body.meta : null;
	const fromMeta = meta && typeof meta === 'object' ? meta.traceparent : undefined;
	const context = parseTraceparent(header) || parseTraceparent(fromMeta);
	return context ? context.traceId : null;
}

module.exports = { parseTraceparent, correlationIdFromPublish };
