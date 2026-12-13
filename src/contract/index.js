/**
 * Public contract exports used by HTTP publish and socket intent handlers.
 */
const {
	PROTOCOL_VERSION,
	MAX_INTENTS,
	EVENT_ALLOWLIST,
	USER_SCOPED_EVENTS,
	DUAL_SCOPED_EVENTS,
	RUNTIMES_SCOPE,
	RUNTIME_SCOPED_EVENTS,
	RUNTIME_SERVICE_KIND,
	SERVICE_SCOPE_PREFIX,
	SERVICE_SCOPED_EVENTS,
	serviceKindFromScope,
	isServiceScopedEvent,
	isAllowedOnServiceScope,
	USER_ACCESS_CHANGED,
	userIdFromScope
} = require('./names');
const { validateEventEnvelope } = require('./envelope');
const { validateIntentsSet } = require('./intents');
const { validationErrors } = require('./errors');
const { SCHEDULE_ALLOWLIST } = require('./schedules');
const { CLOCK_SUBSCRIBERS } = require('./clock');

module.exports = {
	PROTOCOL_VERSION,
	MAX_INTENTS,
	EVENT_ALLOWLIST,
	USER_SCOPED_EVENTS,
	DUAL_SCOPED_EVENTS,
	RUNTIMES_SCOPE,
	RUNTIME_SCOPED_EVENTS,
	RUNTIME_SERVICE_KIND,
	SERVICE_SCOPE_PREFIX,
	SERVICE_SCOPED_EVENTS,
	serviceKindFromScope,
	isServiceScopedEvent,
	isAllowedOnServiceScope,
	USER_ACCESS_CHANGED,
	userIdFromScope,
	validateIntentsSet,
	validateEventEnvelope,
	validationErrors,
	SCHEDULE_ALLOWLIST,
	CLOCK_SUBSCRIBERS
};
