/**
 * How the collab server resolves a Gaia ACL permission from the rows in
 * `GET /api/v1/user/me?include=aclPermissions` (ADR D-032). Gaia stays the
 * authority: collab reads and saves with the users' own tokens.
 */

// Gaia stores `allowed` as an integer (1 allowed, 2 allowed for members, 0 denied); its JSON may carry it as a
// number, a numeric string or a boolean. Unlike the doc's `locked` flag (access.js), 't' and 'true' are not values
// of this column, so they deny.
// This copies Gaia's resolution (rbac D-014, permissive mode), which Gaia does not expose resolved; a change to
// D-014 must change this module and ADR D-032.
const ALLOWED_VALUES = new Set([1, 2, '1', '2', true]);

// Gaia's default permissive mode (rbac D-014): an entity without a row is allowed. Its restrictive mode (missing
// rows deny) is not followed yet.
const MISSING_ROW_ALLOWED = true;

/** Permissions of a malformed answer: nothing is allowed. */
const DENY_ALL = Object.freeze({ allows: () => false });

/**
 * This function returns the resolver of the user's permission rows. A row
 * allows with 1, 2 or true and denies otherwise; any allowing row of the
 * user's roles allows (Gaia D-014). An entity without a row is allowed.
 * Gaia leaves `included` out when there are no rows; an `included` that is
 * present but not a list allows nothing.
 *
 * @method permissionsOf
 * @param {Object} me JSON:API body of `GET /api/v1/user/me?include=aclPermissions`
 * @returns {{allows: Function}} `allows(entity)` → Boolean
 * @public
 */
function permissionsOf(me) {
	const included = me?.included === undefined ? [] : me.included;
	if (!Array.isArray(included)) {
		return DENY_ALL;
	}
	const rows = new Map();
	for (const item of included) {
		const entity = item?.attributes?.entity;
		if (typeof entity === 'string') {
			rows.set(entity, rows.get(entity) === true || ALLOWED_VALUES.has(item.attributes.allowed));
		}
	}
	return Object.freeze({ allows: (entity) => rows.get(entity) ?? MISSING_ROW_ALLOWED });
}

module.exports = { permissionsOf };
