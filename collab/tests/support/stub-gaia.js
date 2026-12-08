const http = require('http');

/**
 * A stub Gaia for the collab tests: users by token with their ACL
 * permissions, docs, and Doccontent rows, answered as JSON:API. It records
 * every request and can refuse Doccontent writes for a token.
 *
 * `createStubGaia()` answers in process through `respond()` (the simulation
 * harness calls it from a fake `fetch`); `startStubGaia()` serves the same
 * stub over HTTP.
 */
function createStubGaia() {
	const users = new Map();
	const docs = new Map();
	const contents = new Map();
	const refusedWriters = new Map();
	const refusedReaders = new Map();
	const versionStates = new Map();
	const versions = new Map();
	const assists = new Map();
	const decisions = new Map();
	let nextVersionStateId = 1;
	let nextVersionId = 1;
	let failCreates = 0;
	let failCreatesStatus = 500;
	let failVersionRows = 0;
	const requests = [];
	let nextContentId = 1;
	let outageStatus = null;

	function reply(status, body) {
		return { status, body };
	}

	function contentResource(row) {
		return { type: 'doccontent', id: row.id, attributes: { ...row.attributes } };
	}

	function versionResource(row) {
		return { type: 'docversion', id: row.id, attributes: { ...row.attributes } };
	}

	/** Gaia's rules for a Docversion create: kind, name, restoredFromId, and the state backing it. */
	function validVersion(attributes) {
		const { kind, name, stateId, restoredFromId, docId } = attributes;
		const state = versionStates.get(String(stateId));
		if (!['auto', 'named', 'restore', 'checkpoint'].includes(kind) || !state || state.attributes.docId !== docId) {
			return false;
		}
		if ([...versions.values()].some((row) => row.attributes.stateId === String(stateId))) {
			return false;
		}
		if (kind === 'named') {
			if (typeof name !== 'string' || name === '' || name.length > 200) {
				return false;
			}
		} else if (name !== undefined && name !== null) {
			return false;
		}
		if (kind === 'restore') {
			return restoredFromId !== undefined && restoredFromId !== null;
		}
		return restoredFromId === undefined || restoredFromId === null;
	}

	/**
	 * Answers one request: `{status, body}`, body undefined for none.
	 * `headers` are lower-case, as Node's IncomingMessage has them.
	 */
	function respond({ method, url: rawUrl, headers, raw }) {
		const url = new URL(rawUrl, 'http://gaia');
		const body = raw ? JSON.parse(raw) : undefined;
		requests.push({ method, path: url.pathname, query: url.searchParams, headers, body });
		if (outageStatus !== null) {
			return reply(outageStatus, { errors: [{}] });
		}
		const token = (headers.authorization || '').replace(/^Bearer /, '');
		const user = users.get(token);
		if (!user) {
			return reply(401, { errors: [{ status: '401' }] });
		}
		if (method === 'GET' && url.pathname === '/api/v1/user/me') {
			return reply(200, {
				data: { type: 'user', id: user.id, attributes: { email: `${user.id}@example.test` } },
				included: Object.entries(user.permissions).map(([entity, allowed], index) => ({
					type: 'userpermission', id: `perm-${index}`, attributes: { entity, allowed }
				}))
			});
		}
		if (method === 'GET' && url.pathname === '/api/v1/doc') {
			const ids = [...docs.keys()].filter((id) => !user.docIds || user.docIds.includes(id));
			return reply(200, { data: ids.slice(0, 1).map((id) => ({ type: 'doc', id, attributes: { ...docs.get(id) } })) });
		}
		const docMatch = /^\/api\/v1\/doc\/([^/]+)$/.exec(url.pathname);
		if (method === 'GET' && docMatch) {
			const doc = docs.get(docMatch[1]);
			if (!doc || (user.docIds && !user.docIds.includes(docMatch[1]))) {
				return reply(404, { errors: [{ status: '404' }] });
			}
			return reply(200, { data: { type: 'doc', id: docMatch[1], attributes: { ...doc } } });
		}
		if (url.pathname === '/api/v1/doccontent' && method === 'GET') {
			const docId = /Doccontent\.docId : ([^)\s]+)/.exec(url.searchParams.get('query') || '')?.[1];
			const rows = [...contents.values()].filter((row) => row.attributes.docId === docId);
			return reply(200, { data: rows.map(contentResource) });
		}
		const assistMatch = /^\/api\/v1\/docassist\/([^/]+)$/.exec(url.pathname);
		if (method === 'GET' && assistMatch) {
			const row = assists.get(assistMatch[1]);
			if (!row || (user.docIds && !user.docIds.includes(row.docId))) {
				return reply(404, { errors: [{ status: '404' }] });
			}
			return reply(200, { data: { type: 'docassist', id: assistMatch[1], attributes: { ...row } } });
		}
		const versionMatch = /^\/api\/v1\/docversion\/([^/]+)$/.exec(url.pathname);
		if (method === 'GET' && versionMatch) {
			if (refusedReaders.has(token)) {
				return reply(refusedReaders.get(token), { errors: [{}] });
			}
			const row = versions.get(versionMatch[1]);
			if (!row || (user.docIds && !user.docIds.includes(row.attributes.docId))) {
				return reply(404, { errors: [{ status: '404' }] });
			}
			const result = { data: versionResource(row) };
			if (url.searchParams.get('include') === 'state') {
				const state = versionStates.get(row.attributes.stateId);
				result.included = [{ type: 'docversionstate', id: state.id, attributes: { ...state.attributes } }];
			}
			return reply(200, result);
		}
		if (refusedWriters.has(token)) {
			return reply(refusedWriters.get(token), { errors: [{}] });
		}
		if (url.pathname === '/api/v1/doccontent' && method === 'POST') {
			const attributes = body.data.attributes;
			if ([...contents.values()].some((row) => row.attributes.docId === attributes.docId)) {
				return reply(422, { errors: [{ status: '422' }] });
			}
			const row = { id: `content-${nextContentId++}`, attributes: { html: null, plainText: null, ...attributes } };
			contents.set(row.id, row);
			return reply(201, { data: contentResource(row) });
		}
		if (method === 'POST' && (url.pathname === '/api/v1/docversionstate' || url.pathname === '/api/v1/docversion')) {
			if (failCreates > 0) {
				failCreates--;
				return reply(failCreatesStatus, { errors: [{}] });
			}
			const attributes = body.data.attributes;
			const doc = docs.get(attributes.docId);
			if (!doc || doc.locked || (user.docIds && !user.docIds.includes(attributes.docId))) {
				return reply(422, { errors: [{ status: '422' }] });
			}
			if (url.pathname === '/api/v1/docversionstate') {
				const row = { id: `vstate-${nextVersionStateId++}`, attributes: { ...attributes } };
				versionStates.set(row.id, row);
				return reply(201, { data: { type: 'docversionstate', id: row.id, attributes: { ...row.attributes } } });
			}
			if (failVersionRows > 0) {
				failVersionRows--;
				return reply(500, { errors: [{}] });
			}
			if (!validVersion(attributes)) {
				return reply(422, { errors: [{ status: '422' }] });
			}
			const state = versionStates.get(String(attributes.stateId));
			const row = {
				id: `version-${nextVersionId++}`,
				attributes: { name: null, restoredFromId: null, ...attributes, stateId: String(attributes.stateId), byteSize: state.attributes.byteSize }
			};
			versions.set(row.id, row);
			return reply(201, { data: versionResource(row) });
		}
		if (method === 'POST' && url.pathname === '/api/v1/docassistdecision') {
			const attributes = body.data.attributes;
			if ([...decisions.values()].some((row) => row.attributes.docassistId === attributes.docassistId && row.attributes.suggestionId === attributes.suggestionId)) {
				return reply(422, { errors: [{ status: '422' }] });
			}
			const row = { id: `decision-${decisions.size + 1}`, createdBy: token, attributes: { reason: null, ...attributes } };
			decisions.set(row.id, row);
			return reply(201, { data: { type: 'docassistdecision', id: row.id, attributes: { ...row.attributes } } });
		}
		const decisionMatch = /^\/api\/v1\/docassistdecision\/([^/]+)$/.exec(url.pathname);
		if (decisionMatch && method === 'PATCH') {
			const row = decisions.get(decisionMatch[1]);
			if (!row) {
				return reply(404, { errors: [{ status: '404' }] });
			}
			if (row.createdBy !== token || row.attributes.outcome !== 'rejected' || row.attributes.reason !== null) {
				return reply(422, { errors: [{ status: '422' }] });
			}
			row.attributes.reason = body.data.attributes.reason;
			return reply(200, { data: { type: 'docassistdecision', id: row.id, attributes: { ...row.attributes } } });
		}
		const contentMatch = /^\/api\/v1\/doccontent\/([^/]+)$/.exec(url.pathname);
		if (contentMatch && method === 'PATCH') {
			const row = contents.get(contentMatch[1]);
			if (!row) {
				return reply(404, { errors: [{ status: '404' }] });
			}
			Object.assign(row.attributes, body.data.attributes);
			return reply(200, { data: contentResource(row) });
		}
		return reply(404, { errors: [{ status: '404' }] });
	}

	return {
		respond,
		requests,
		contents,
		versionStates,
		versions,
		assists,
		/** Adds a Docassist request (Gaia Docs D-008): `docId`, `agentUserId`, `requestedBy`, `status`. */
		addAssist(id, attributes) {
			assists.set(id, { status: 'running', dateFinished: null, ...attributes });
		},
		addUser(token, { id, permissions, docIds }) {
			users.set(token, { id, permissions, docIds });
		},
		removeUser(token) {
			users.delete(token);
		},
		addDoc(id, attributes) {
			docs.set(id, { projectId: 'project-1', locked: false, ...attributes });
		},
		outage(status) {
			outageStatus = status;
		},
		lockDoc(id, locked) {
			docs.get(id).locked = locked;
		},
		setAiMode(id, aiMode) {
			docs.get(id).aiMode = aiMode;
		},
		deleteDoc(id) {
			docs.delete(id);
		},
		addContent(attributes) {
			const row = { id: `content-${nextContentId++}`, attributes: { html: null, plainText: null, ...attributes } };
			contents.set(row.id, row);
			return row;
		},
		refuseWrites(token, status) {
			refusedWriters.set(token, status);
		},
		refuseReads(token, status) {
			refusedReaders.set(token, status);
		},
		failNextCreates(count, status = 500) {
			failCreates = count;
			failCreatesStatus = status;
		},
		/** Adds a version with its snapshot as if Gaia had it already; returns its id. */
		addVersion({ docId, state, schemaVersion = 1, kind = 'auto' }) {
			const stateRow = { id: `vstate-${nextVersionStateId++}`, attributes: { docId, projectId: 'project-1', state, byteSize: state.length } };
			versionStates.set(stateRow.id, stateRow);
			const row = {
				id: `version-${nextVersionId++}`,
				attributes: { docId, projectId: 'project-1', stateId: stateRow.id, kind, name: null, restoredFromId: null, schemaVersion, byteSize: state.length }
			};
			versions.set(row.id, row);
			return row.id;
		},
		failNextVersionRows(count) {
			failVersionRows = count;
		},
		allowWrites(token) {
			refusedWriters.delete(token);
		},
		deleteContent(id) {
			contents.delete(id);
		},
		writes() {
			return requests.filter((request) => request.path.startsWith('/api/v1/doccontent') && request.method !== 'GET');
		},
		/** Recorded suggestion decisions: `{id, createdBy (token), attributes}`. */
		decisions() {
			return [...decisions.values()].map((row) => ({ ...row, attributes: { ...row.attributes } }));
		}
	};
}

/**
 * Serves a stub Gaia over HTTP on a free local port. `delay(ms)` holds
 * every answer for that long.
 */
async function startStubGaia() {
	const stub = createStubGaia();
	let delayMs = 0;

	function answer(req, res, raw) {
		const { status, body } = stub.respond({ method: req.method, url: req.url, headers: req.headers, raw });
		res.writeHead(status, { 'Content-Type': 'application/json' });
		res.end(body === undefined ? '' : JSON.stringify(body));
	}

	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', (chunk) => {
			raw += chunk;
		});
		req.on('end', () => (delayMs > 0 ? setTimeout(() => answer(req, res, raw), delayMs) : answer(req, res, raw)));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

	return Object.assign(stub, {
		url: `http://127.0.0.1:${server.address().port}`,
		delay(ms) {
			delayMs = ms;
		},
		close() {
			server.closeAllConnections?.();
			return new Promise((resolve) => server.close(resolve));
		}
	});
}

/** Permissions of a user who may read and edit docs. */
const WRITER = { 'doc.get': 1, 'doc.update': 1, 'doccontent.get': 1, 'doccontent.create': 1, 'doccontent.update': 1 };

/** Permissions of a user who may only read docs. */
const READER = { 'doc.get': 1, 'doc.update': 0, 'doccontent.get': 1 };

module.exports = { createStubGaia, startStubGaia, WRITER, READER };
