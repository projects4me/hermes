const test = require('node:test');
const assert = require('node:assert/strict');
const { userIdOf, canOpen, canWrite, mayUpdate } = require('../src/access');
const { permissionsOf } = require('../src/permissions');

/** A `GET /api/v1/user/me?include=aclPermissions` body with these permission rows. */
function me(rows) {
	return {
		data: { type: 'user', id: 'user-1', attributes: {} },
		included: rows.map(([entity, allowed], index) => ({ type: 'userpermission', id: `perm-${index}`, attributes: { entity, allowed } }))
	};
}

const OPEN_DOC = { data: { type: 'doc', id: 'doc-1', attributes: { projectId: 'project-1', locked: false } } };
const LOCKED_DOC = { data: { type: 'doc', id: 'doc-1', attributes: { projectId: 'project-1', locked: true } } };

test('a permission without a row is allowed, as in Gaia\'s permissive default', () => {
	const permissions = permissionsOf(me([]));

	assert.equal(permissions.allows('doc.get'), true);
	assert.equal(canOpen(permissions), true);
	assert.equal(mayUpdate(permissions), true);
	assert.equal(canWrite(permissions, OPEN_DOC), true);
});

test('a body without included rows allows, and other entities\' rows do not decide', () => {
	assert.equal(canOpen(permissionsOf({ data: { id: 'user-1' } })), true);
	assert.equal(canOpen(permissionsOf(me([['issue.get', 0], ['doccontent.get', 0]]))), true);
});

test('an included that is not a list allows nothing', () => {
	for (const included of [null, {}, 'x', 5]) {
		const permissions = permissionsOf({ ...me([]), included });
		assert.equal(canOpen(permissions), false);
		assert.equal(mayUpdate(permissions), false);
	}
});

test('userIdOf reads the user id, or null when the body names no user', () => {
	assert.equal(userIdOf({ data: { id: 7 } }), '7');
	for (const body of [null, undefined, {}, { data: {} }, { data: { id: null } }]) {
		assert.equal(userIdOf(body), null);
	}
});

test('malformed items are skipped without throwing: they are not rows', () => {
	const malformed = [null, {}, { attributes: null }, { attributes: { entity: 5, allowed: 0 } }, { attributes: { allowed: 0 } }];
	assert.equal(canOpen(permissionsOf({ ...me([]), included: malformed })), true);
	assert.equal(canOpen(permissionsOf({ ...me([]), included: [...malformed, ...me([['doc.get', 0]]).included] })), false);
});

test('a row without an allowed value, or with another value, denies', () => {
	for (const allowed of [undefined, 'true', 't', 3, -1]) {
		assert.equal(canOpen(permissionsOf(me([['doc.get', allowed]]))), false, `allowed ${JSON.stringify(allowed)}`);
	}
});

test('an explicit row decides: 1, 2 and true allow, 0 and false deny', () => {
	for (const allowed of [1, 2, '1', '2', true]) {
		assert.equal(canOpen(permissionsOf(me([['doc.get', allowed]]))), true, `allowed ${JSON.stringify(allowed)}`);
	}
	for (const allowed of [0, '0', false, '', null]) {
		assert.equal(canOpen(permissionsOf(me([['doc.get', allowed]]))), false, `allowed ${JSON.stringify(allowed)}`);
	}
});

test('an explicit doc.update 0 leaves the doc readable but not writable', () => {
	const permissions = permissionsOf(me([['doc.update', 0]]));

	assert.equal(canOpen(permissions), true);
	assert.equal(mayUpdate(permissions), false);
	assert.equal(canWrite(permissions, OPEN_DOC), false);
});

test('a locked doc is not writable, with or without a doc.update row', () => {
	assert.equal(canWrite(permissionsOf(me([])), LOCKED_DOC), false);
	assert.equal(canWrite(permissionsOf(me([['doc.update', 1]])), LOCKED_DOC), false);
	assert.equal(mayUpdate(permissionsOf(me([]))), true);
});

test('rows of several roles: any allowing row allows, as Gaia combines them', () => {
	assert.equal(canOpen(permissionsOf(me([['doc.get', 0], ['doc.get', 1]]))), true);
	assert.equal(canOpen(permissionsOf(me([['doc.get', 1], ['doc.get', 0]]))), true);
	assert.equal(canOpen(permissionsOf(me([['doc.get', 0], ['doc.get', 0]]))), false);
});
