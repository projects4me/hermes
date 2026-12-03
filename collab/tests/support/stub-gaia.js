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
	const requests = [];
	let nextContentId = 1;
	let outageStatus = null;

	function reply(status, body) {
		return { status, body };
	}

	function contentResource(row) {
		return { type: 'doccontent', id: row.id, attributes: { ...row.attributes } };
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
		addUser(token, { id, permissions, docIds }) {
			users.set(token, { id, permissions, docIds });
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
		allowWrites(token) {
			refusedWriters.delete(token);
		},
		deleteContent(id) {
			contents.delete(id);
		},
		writes() {
			return requests.filter((request) => request.path.startsWith('/api/v1/doccontent') && request.method !== 'GET');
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
