/**
 * Schedule allowlist (D-031): the named schedules Hermes ticks for Gaia, with
 * their default interval in seconds. It must match Gaia's schedule registry
 * (`app/metadata/schedules.php`, exported as `docs/generated/schedules.json`):
 * same names, same intervals. CI checks it with
 * `scripts/check-schedule-registry.js`.
 */
const SCHEDULE_ALLOWLIST = Object.freeze({
	'docs.reconcile': Object.freeze({ intervalSeconds: 3600 })
});

module.exports = { SCHEDULE_ALLOWLIST };
