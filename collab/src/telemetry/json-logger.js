const { redact } = require('./redact');

/**
 * Fields every line owns; caller fields with these names are dropped so a
 * log call can't spoof the level, time or service.
 */
const RESERVED = ['ts', 'level', 'msg', 'service'];

/**
 * This function turns the optional second log argument into fields: an
 * object is used as is, an Error or any other value becomes `detail`.
 *
 * @method toFields
 * @param {*} extra Second argument of a log call
 * @returns {Object} Fields to merge into the line
 * @private
 */
function toFields(extra) {
	if (extra === undefined) {
		return {};
	}
	if (extra !== null && typeof extra === 'object' && !Array.isArray(extra) && !(extra instanceof Error)) {
		return extra;
	}
	return { detail: extra };
}

/**
 * This function creates the structured logger: one JSON object per line with
 * ts, level, msg, service and correlation_id, plus the caller's fields with
 * the deny list redacted. It implements the info/warn/error(msg, fields)
 * interface Hermes injects as `logger`; `child(fields)` binds fields (such
 * as correlation_id) to every line it writes.
 *
 * @method createJsonLogger
 * @param {Object} [options]
 * @param {String} [options.service] Service name on every line (defaults to "collab")
 * @param {Function} [options.write] Writes one finished line (defaults to stdout, stderr for errors)
 * @param {Function} [options.now] Clock returning a Date
 * @param {Object} [options.bound] Fields bound to every line
 * @returns {{info: Function, warn: Function, error: Function, child: Function}}
 * @public
 */
function createJsonLogger({
	service = 'collab',
	write = (level, line) => (level === 'error' ? process.stderr : process.stdout).write(`${line}\n`),
	now = () => new Date(),
	bound = {}
} = {}) {
	/**
	 * This function writes one log line at the given level.
	 *
	 * @method log
	 * @param {String} level info, warn or error
	 * @param {*} msg Message
	 * @param {*} [extra] Fields object, Error or detail value
	 * @returns {void}
	 * @private
	 */
	function log(level, msg, extra) {
		let line;
		try {
			line = buildLine(level, msg, extra);
		} catch (error) {
			// A log call never takes its caller down (a BigInt or a throwing getter).
			line = JSON.stringify({ ts: now().toISOString(), level, msg: String(msg), service, correlation_id: null, log_error: error.message });
		}
		write(level, line);
	}

	/**
	 * This function builds one JSON log line.
	 *
	 * @method buildLine
	 * @param {String} level info, warn or error
	 * @param {*} msg Message
	 * @param {*} [extra] Fields object, Error or detail value
	 * @returns {String} The serialized line
	 * @private
	 */
	function buildLine(level, msg, extra) {
		const fields = redact({ ...bound, ...toFields(extra) });
		for (const name of RESERVED) {
			delete fields[name];
		}
		const line = {
			ts: now().toISOString(),
			level,
			msg: msg instanceof Error ? msg.message : String(msg),
			service,
			correlation_id: fields.correlation_id || null,
			...fields
		};
		return JSON.stringify(line);
	}

	return {
		info: (msg, extra) => log('info', msg, extra),
		warn: (msg, extra) => log('warn', msg, extra),
		error: (msg, extra) => log('error', msg, extra),
		child: (fields) => createJsonLogger({ service, write, now, bound: { ...bound, ...fields } })
	};
}

/**
 * This function returns a logger that tags every line with the correlation
 * id, or the logger itself when there is no id or it can't bind fields
 * (a plain console).
 *
 * @method withCorrelation
 * @param {Object} logger Injected logger
 * @param {String|null} correlationId Correlation id (a trace id)
 * @returns {Object} Logger with the same interface
 * @public
 */
function withCorrelation(logger, correlationId) {
	if (!correlationId || typeof logger.child !== 'function') {
		return logger;
	}
	return logger.child({ correlation_id: correlationId });
}

module.exports = { createJsonLogger, withCorrelation };
