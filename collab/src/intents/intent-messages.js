/**
 * The frames of the agent intent API (contract §1): the error codes with the
 * close code each takes at `hello`, and the server's messages. This is the
 * contract with the agents (Clio in Ares).
 */
const { SCHEMA_VERSION } = require('deltos');

const PROTOCOL_VERSION = 1;

/** Close code of a refused `hello`, by error code (§1.2, §1.9). */
const HELLO_CLOSE_CODES = Object.freeze({
	bad_message: 4400,
	unauthenticated: 4401,
	forbidden: 4403,
	request_mismatch: 4403,
	doc_locked: 4403,
	ai_mode: 4403,
	// The contract names no close code for no_writer; it is a refusal of access to the doc for now.
	no_writer: 4403,
	protocol_version: 4409,
	schema_version: 4409,
	too_many_sessions: 4429,
	checkpoint_failed: 4503,
	internal: 1011
});

/** Close events the session ends with outside a `hello` refusal. */
const CLOSE_EVENTS = Object.freeze({
	stopped: Object.freeze({ code: 1000, reason: 'stopped' }),
	binaryFrame: Object.freeze({ code: 4400, reason: 'binary frame' }),
	frameTooLarge: Object.freeze({ code: 1009, reason: 'frame too large' }),
	shutdown: Object.freeze({ code: 1001, reason: 'server shutting down' }),
	rateLimited: Object.freeze({ code: 4429, reason: 'rate limited' }),
	accessEnded: Object.freeze({ code: 4403, reason: 'access ended' })
});

/** Reasons a `stop` message may give (§1.5). */
const STOP_REASONS = Object.freeze(['done', 'cancelled', 'failed']);

/**
 * Error answered to an agent: one code of §1.9, a message without tokens or
 * content, and optional details.
 *
 * @class IntentError
 * @public
 */
class IntentError extends Error {
	/**
	 * @param {String} code Error code of §1.9
	 * @param {String} message Human-readable reason
	 * @param {Object} [details]
	 */
	constructor(code, message, details) {
		super(message);
		this.name = 'IntentError';
		this.code = code;
		this.details = details;
	}
}

/**
 * @method errorFrame
 * @param {String|null} ref The ref of the message answered, null for none
 * @param {IntentError} error
 * @returns {String} JSON
 * @public
 */
function errorFrame(ref, error) {
	const frame = { type: 'error' };
	if (ref !== null && ref !== undefined) {
		frame.ref = ref;
	}
	Object.assign(frame, { code: error.code, message: error.message });
	if (error.details !== undefined) {
		frame.details = error.details;
	}
	return JSON.stringify(frame);
}

/**
 * @method okFrame
 * @param {String} ref
 * @param {Object} [fields] Fields the handler answers with
 * @returns {String} JSON
 * @public
 */
function okFrame(ref, fields = {}) {
	return JSON.stringify({ ...fields, type: 'ok', ref });
}

/**
 * This function returns `ready` (§1.2). An observe session's (§1.12) acts for
 * nobody and takes no checkpoint: `actedFor` and `checkpointVersionId` are
 * null, and it says `observe: true`.
 *
 * @method readyFrame
 * @param {Object} ready `sessionId`, `actedFor`, `checkpointVersionId`, `limits`, `observe`
 * @returns {String} JSON
 * @public
 */
function readyFrame({ sessionId, actedFor, checkpointVersionId, limits, observe = false }) {
	if (observe) {
		return JSON.stringify({ type: 'ready', sessionId, observe: true, actedFor: null, checkpointVersionId: null, limits });
	}
	return JSON.stringify({ type: 'ready', sessionId, actedFor, checkpointVersionId, limits });
}

/**
 * @method snapshotFrame
 * @param {Number} seq
 * @param {Object} view `blocks`, `suggestions`, `notes` (doc-view)
 * @returns {String} JSON
 * @public
 */
function snapshotFrame(seq, { blocks, suggestions, notes }) {
	return JSON.stringify({ type: 'snapshot', seq, schemaVersion: SCHEMA_VERSION, blocks, suggestions, notes });
}

/**
 * @method changesFrame
 * @param {Number} seq
 * @param {Array<String>} origin Who caused the changes: `person`, `self`, `agent`, `restore`
 * @param {Object} diff `blocks`, `suggestions`, `notes` (view-diff)
 * @returns {String} JSON
 * @public
 */
function changesFrame(seq, origin, { blocks, suggestions, notes }) {
	return JSON.stringify({ type: 'changes', seq, origin, blocks, suggestions, notes });
}

/**
 * @method suggestionFrame
 * @param {{id: String, state: String, by: String|null, reason: String|undefined}} decision `state` is
 *   `accepted`, `edited`, `rejected` or `expired`; `reason` only on the second frame of a rejection
 * @returns {String} JSON
 * @public
 */
function suggestionFrame({ id, state, by, reason }) {
	return JSON.stringify(reason === undefined ? { type: 'suggestion', id, state, by } : { type: 'suggestion', id, state, by, reason });
}

/**
 * @method leaseEndedFrame
 * @param {{leaseId: String, reason: String}} ended
 * @returns {String} JSON
 * @public
 */
function leaseEndedFrame({ leaseId, reason }) {
	return JSON.stringify({ type: 'lease.ended', leaseId, reason });
}

/**
 * @method stoppedFrame
 * @param {String} reason
 * @returns {String} JSON
 * @public
 */
function stoppedFrame(reason) {
	return JSON.stringify({ type: 'stopped', reason });
}

/**
 * This function checks the shape of a `hello` (§1.1) and returns its fields.
 * A `hello` with `observe: true` opens a read-only session (§1.12) and names
 * no `requestId`. The versions are checked later, after Gaia's checks (§1.2
 * order).
 *
 * @method parseHello
 * @param {*} message Parsed frame
 * @returns {{protocolVersion: *, schemaVersion: *, docId: String, requestId: String|null, token: String,
 *   observe: Boolean}}
 * @throws {IntentError} `bad_message` for any other frame, `unauthenticated` for a missing token
 * @public
 */
function parseHello(message) {
	if (message === null || typeof message !== 'object' || message.type !== 'hello') {
		throw new IntentError('bad_message', 'The first message must be hello');
	}
	if (message.observe !== undefined && typeof message.observe !== 'boolean') {
		throw new IntentError('bad_message', 'hello.observe must be a boolean');
	}
	const observe = message.observe === true;
	if (observe && message.requestId !== undefined) {
		throw new IntentError('bad_message', 'An observe hello names no requestId');
	}
	for (const field of observe ? ['docId'] : ['docId', 'requestId']) {
		if (typeof message[field] !== 'string' || message[field] === '' || message[field].length > 64) {
			throw new IntentError('bad_message', `hello.${field} must be a non-empty string`);
		}
	}
	if (typeof message.token !== 'string' || message.token === '') {
		throw new IntentError('unauthenticated', 'hello.token is missing');
	}
	const { protocolVersion, schemaVersion, docId, token } = message;
	return { protocolVersion, schemaVersion, docId, requestId: observe ? null : message.requestId, token, observe };
}

/**
 * This function checks the shape and the version of a `watch` (§1.11).
 *
 * @method parseWatch
 * @param {*} message Parsed frame
 * @returns {{token: String}}
 * @throws {IntentError} `bad_message` for any other frame, `unauthenticated` for a missing token,
 *   `protocol_version` for another version
 * @public
 */
function parseWatch(message) {
	if (message === null || typeof message !== 'object' || message.type !== 'watch') {
		throw new IntentError('bad_message', 'The first message must be hello or watch');
	}
	if (typeof message.token !== 'string' || message.token === '') {
		throw new IntentError('unauthenticated', 'watch.token is missing');
	}
	if (message.protocolVersion !== PROTOCOL_VERSION) {
		throw new IntentError('protocol_version', `This server speaks protocol version ${PROTOCOL_VERSION}`);
	}
	return { token: message.token };
}

/**
 * @method watchingFrame
 * @param {{watchId: String, activityIntervalMs: Number}} watching
 * @returns {String} JSON
 * @public
 */
function watchingFrame({ watchId, activityIntervalMs }) {
	return JSON.stringify({ type: 'watching', watchId, activityIntervalMs });
}

/**
 * @method activityFrame
 * @param {{docId: String, projectId: String, aiMode: String, by: Array<String>, at: String}} activity
 * @returns {String} JSON
 * @public
 */
function activityFrame({ docId, projectId, aiMode, by, at }) {
	return JSON.stringify({ type: 'activity', docId, projectId, aiMode, by, at });
}

/**
 * This function checks the versions a `hello` names against the server's (§1.2 step 4).
 *
 * @method checkVersions
 * @param {{protocolVersion: *, schemaVersion: *}} hello
 * @throws {IntentError} `protocol_version` or `schema_version`
 * @public
 */
function checkVersions({ protocolVersion, schemaVersion }) {
	if (protocolVersion !== PROTOCOL_VERSION) {
		throw new IntentError('protocol_version', `This server speaks protocol version ${PROTOCOL_VERSION}`);
	}
	if (schemaVersion !== SCHEMA_VERSION) {
		throw new IntentError('schema_version', `This server's schema version is ${SCHEMA_VERSION}`);
	}
}

module.exports = {
	PROTOCOL_VERSION,
	HELLO_CLOSE_CODES,
	CLOSE_EVENTS,
	STOP_REASONS,
	IntentError,
	errorFrame,
	okFrame,
	readyFrame,
	snapshotFrame,
	changesFrame,
	suggestionFrame,
	leaseEndedFrame,
	stoppedFrame,
	parseHello,
	parseWatch,
	watchingFrame,
	activityFrame,
	checkVersions
};
