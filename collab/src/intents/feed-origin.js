/**
 * Who caused a Yjs transaction, as the change feed names it (contract §1.7,
 * §1.8): `self` (this session), `agent` (another session), `restore`, or
 * `person` for everything else (a connection of the editor).
 */
const { RESTORE_ORIGIN } = require('../fragment-restore');

const AGENT_ORIGIN_PREFIX = 'agent:';

/**
 * @method isAgentOrigin
 * @param {*} origin The Yjs transaction origin
 * @returns {Boolean} Whether an agent session's write caused the transaction
 * @public
 */
function isAgentOrigin(origin) {
	return typeof origin === 'string' && origin.startsWith(AGENT_ORIGIN_PREFIX);
}

/**
 * This function names the origin of a transaction.
 *
 * @method classifyOrigin
 * @param {*} origin The Yjs transaction origin
 * @param {String} sessionId The agent session the feed belongs to
 * @returns {{kind: String, userId: String|null}} `kind` is `person`, `self`, `agent` or `restore`; `userId` is
 *   the person's id, when the origin is a person's connection
 * @public
 */
function classifyOrigin(origin, sessionId) {
	if (origin === RESTORE_ORIGIN) {
		return { kind: 'restore', userId: null };
	}
	if (isAgentOrigin(origin)) {
		return { kind: origin === `${AGENT_ORIGIN_PREFIX}${sessionId}` ? 'self' : 'agent', userId: null };
	}
	const userId = origin?.context?.userId;
	return { kind: 'person', userId: userId === undefined || userId === null ? null : String(userId) };
}

/**
 * This function returns the person whose connection made a transaction.
 *
 * @method personIdOf
 * @param {*} origin The Yjs transaction origin
 * @returns {String|null} The user id, or null when no person's connection made it (an agent, a restore, the
 *   server itself)
 * @public
 */
function personIdOf(origin) {
	const { kind, userId } = classifyOrigin(origin, null);
	return kind === 'person' ? userId : null;
}

module.exports = { AGENT_ORIGIN_PREFIX, classifyOrigin, isAgentOrigin, personIdOf };
