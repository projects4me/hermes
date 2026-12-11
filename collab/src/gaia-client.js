/**
 * Gaia gateway of the collab server. Every call is made with the connected
 * user's own OAuth token (Gaia Docs D-003), so Gaia's ACL decides what the
 * user may read and write. Modelled on the relay's `src/auth/gaia-session.js`
 * but kept separate: collab/ shares no code with the relay (D-022).
 */

/**
 * Error from a Gaia call. It carries the HTTP status but never the request,
 * the token or the response body, so neither can reach a log through it.
 *
 * @class GaiaError
 * @public
 */
class GaiaError extends Error {
	/**
	 * @param {String} message Message without tokens or content
	 * @param {Number} [status] HTTP status, if Gaia answered
	 */
	constructor(message, status) {
		super(message);
		this.name = 'GaiaError';
		this.status = status;
	}
}

/**
 * This function returns the Gaia client used by the collab server.
 *
 * @method createGaiaClient
 * @param {Object} options
 * @param {String} options.gaiaUrl Gaia origin without a trailing slash
 * @param {Number} [options.timeoutMs] Request timeout
 * @returns {Object} `{getMe, getDoc, findContent, createContent, updateContent, createVersionState, createVersion, createDecision, addDecisionReason, getAssist, getVersion}`
 * @public
 */
function createGaiaClient({ gaiaUrl, timeoutMs = 5000 }) {
	/**
	 * This function sends one JSON:API request to Gaia and parses the answer.
	 *
	 * @method send
	 * @param {String} label Call name used in error messages
	 * @param {String} token User's OAuth access token
	 * @param {String} method HTTP method
	 * @param {String} path Path and query below the Gaia origin
	 * @param {Object} [body] JSON body
	 * @returns {Promise<Object>} Parsed body of a 2xx answer
	 * @throws {GaiaError} On a non-2xx answer, a timeout or a network error
	 * @private
	 */
	async function send(label, token, method, path, body) {
		let response;
		try {
			response = await fetch(`${gaiaUrl}${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: 'application/json',
					...(body === undefined ? {} : { 'Content-Type': 'application/json' })
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs)
			});
		} catch (error) {
			throw new GaiaError(`gaia ${label} unreachable (${error.name})`);
		}
		if (!response.ok) {
			await response.arrayBuffer().catch(() => null);
			throw new GaiaError(`gaia ${label} answered ${response.status}`, response.status);
		}
		try {
			return await response.json();
		} catch {
			throw new GaiaError(`gaia ${label} answered invalid JSON`, response.status);
		}
	}

	/**
	 * This function reads the id of a created row.
	 *
	 * @method requireId
	 * @param {Object} body Parsed answer
	 * @param {String} label Call name used in the error message
	 * @returns {String} The id
	 * @throws {GaiaError} If the answer has no id
	 * @private
	 */
	function requireId(body, label) {
		const id = body?.data?.id;
		if (id === undefined || id === null || id === '') {
			throw new GaiaError(`gaia ${label} answered without an id`);
		}
		return String(id);
	}

	return {
		/**
		 * This function reads the token's user with its ACL permissions.
		 *
		 * @method getMe
		 * @param {String} token
		 * @returns {Promise<Object>} JSON:API body of `GET /api/v1/user/me`
		 * @public
		 */
		getMe(token) {
			return send('user/me', token, 'GET', '/api/v1/user/me?include=aclPermissions');
		},

		/**
		 * This function reads one doc as the token's user.
		 *
		 * @method getDoc
		 * @param {String} token
		 * @param {String} docId
		 * @returns {Promise<Object>} JSON:API body of `GET /api/v1/doc/{id}`
		 * @public
		 */
		getDoc(token, docId) {
			return send('doc', token, 'GET', `/api/v1/doc/${encodeURIComponent(docId)}`);
		},

		/**
		 * This function lists at most one doc the token may read. It checks a token that has no user (a
		 * service token, Gaia rbac D-066): Gaia answers 401 when the token is refused or reaches no doc.
		 *
		 * @method listOneDoc
		 * @param {String} token
		 * @returns {Promise<Object>} JSON:API body of `GET /api/v1/doc?limit=1`
		 * @public
		 */
		listOneDoc(token) {
			return send('doc list', token, 'GET', '/api/v1/doc?limit=1');
		},

		/**
		 * This function finds the Doccontent row of a doc (Gaia Docs D-004: one row per doc).
		 *
		 * @method findContent
		 * @param {String} token
		 * @param {String} docId
		 * @returns {Promise<{id: String, state: String|null, html: String|null}|null>} The row, or null
		 * @public
		 */
		async findContent(token, docId) {
			const query = new URLSearchParams({ query: `((Doccontent.docId : ${docId}))` });
			const body = await send('doccontent list', token, 'GET', `/api/v1/doccontent?${query}`);
			const row = Array.isArray(body?.data) ? body.data.find((item) => String(item?.attributes?.docId) === String(docId)) : null;
			if (!row) {
				return null;
			}
			return {
				id: String(row.id),
				state: typeof row.attributes.state === 'string' ? row.attributes.state : null,
				html: typeof row.attributes.html === 'string' ? row.attributes.html : null
			};
		},

		/**
		 * This function creates the Doccontent row of a doc.
		 *
		 * @method createContent
		 * @param {String} token
		 * @param {Object} attributes `docId`, `projectId`, `state`, `byteSize` and optionally `html`, `plainText`
		 * @returns {Promise<String>} Id of the new row
		 * @public
		 */
		async createContent(token, attributes) {
			const body = await send('doccontent create', token, 'POST', '/api/v1/doccontent', {
				data: { type: 'doccontent', attributes }
			});
			const id = body?.data?.id;
			if (id === undefined || id === null || id === '') {
				throw new GaiaError('gaia doccontent create answered without an id');
			}
			return String(id);
		},

		/**
		 * This function updates a Doccontent row.
		 *
		 * @method updateContent
		 * @param {String} token
		 * @param {String} contentId
		 * @param {Object} attributes `state`, `byteSize` and optionally `html`, `plainText`
		 * @returns {Promise<void>}
		 * @public
		 */
		async updateContent(token, contentId, attributes) {
			await send('doccontent update', token, 'PATCH', `/api/v1/doccontent/${encodeURIComponent(contentId)}`, {
				data: { type: 'doccontent', id: contentId, attributes }
			});
		},

		/**
		 * This function creates the Docversionstate row holding a version's snapshot.
		 *
		 * @method createVersionState
		 * @param {String} token
		 * @param {Object} attributes `docId`, `projectId`, `state`, `byteSize`
		 * @returns {Promise<String>} Id of the new row
		 * @public
		 */
		async createVersionState(token, { docId, projectId, state, byteSize }) {
			const body = await send('docversionstate create', token, 'POST', '/api/v1/docversionstate', {
				data: { type: 'docversionstate', attributes: { docId, projectId, state, byteSize } }
			});
			return requireId(body, 'docversionstate create');
		},

		/**
		 * This function creates the Docversion list row for a stored snapshot.
		 * Gaia copies the byte size from the state row. If this call fails after `createVersionState`,
		 * the state row stays unused: retry only this call with the same `stateId`.
		 *
		 * @method createVersion
		 * @param {String} token
		 * @param {Object} attributes `docId`, `projectId`, `stateId`, `kind`, `schemaVersion`, optional `name`,
		 *   `restoredFromId`, `requestId` (checkpoint versions: the Docassist id)
		 * @returns {Promise<String>} Id of the new row
		 * @public
		 */
		async createVersion(token, { docId, projectId, stateId, kind, name, schemaVersion, restoredFromId, requestId }) {
			const attributes = { docId, projectId, stateId, kind, schemaVersion };
			if (name !== undefined) {
				attributes.name = name;
			}
			if (restoredFromId !== undefined) {
				attributes.restoredFromId = restoredFromId;
			}
			if (requestId !== undefined) {
				attributes.requestId = requestId;
			}
			const body = await send('docversion create', token, 'POST', '/api/v1/docversion', {
				data: { type: 'docversion', attributes }
			});
			return requireId(body, 'docversion create');
		},

		/**
		 * This function records what became of one suggestion of a Docassist request (contract §2.3). Gaia
		 * refuses a second row for the same request and suggestion with 422.
		 *
		 * @method createDecision
		 * @param {String} token The deciding person's token, or a writer's for `expired`
		 * @param {Object} attributes `docassistId`, `docId`, `projectId`, `suggestionId`, `outcome`
		 * @returns {Promise<String>} Id of the new row
		 * @public
		 */
		async createDecision(token, { docassistId, docId, projectId, suggestionId, outcome }) {
			const body = await send('docassistdecision create', token, 'POST', '/api/v1/docassistdecision', {
				data: { type: 'docassistdecision', attributes: { docassistId, docId, projectId, suggestionId, outcome } }
			});
			return requireId(body, 'docassistdecision create');
		},

		/**
		 * This function adds the rejection reason to a recorded decision; Gaia allows it once, by the person who
		 * decided.
		 *
		 * @method addDecisionReason
		 * @param {String} token
		 * @param {String} decisionId
		 * @param {String} reason
		 * @returns {Promise<void>}
		 * @public
		 */
		async addDecisionReason(token, decisionId, reason) {
			await send('docassistdecision update', token, 'PATCH', `/api/v1/docassistdecision/${encodeURIComponent(decisionId)}`, {
				data: { type: 'docassistdecision', id: decisionId, attributes: { reason } }
			});
		},

		/**
		 * This function reads one Docassist request (Gaia Docs D-008): the AI request an agent session works for.
		 *
		 * @method getAssist
		 * @param {String} token
		 * @param {String} requestId
		 * @returns {Promise<{id: String, docId: String|null, agentUserId: String|null, requestedBy: String|null,
		 *   kind: String|null, status: String|null, finished: Boolean}|null>} The request, or null on 403 or 404
		 * @throws {GaiaError} On any other failure, or an answer without data
		 * @public
		 */
		async getAssist(token, requestId) {
			let body;
			try {
				body = await send('docassist get', token, 'GET', `/api/v1/docassist/${encodeURIComponent(requestId)}`);
			} catch (error) {
				if (error instanceof GaiaError && (error.status === 403 || error.status === 404)) {
					return null;
				}
				throw error;
			}
			const data = body?.data;
			if (!data || data.id === undefined || data.id === null) {
				throw new GaiaError('gaia docassist get answered without data');
			}
			const attributes = data.attributes ?? {};
			const text = (value) => (value === undefined || value === null || value === '' ? null : String(value));
			return {
				id: String(data.id),
				docId: text(attributes.docId),
				agentUserId: text(attributes.agentUserId),
				requestedBy: text(attributes.requestedBy),
				kind: text(attributes.kind),
				status: text(attributes.status),
				finished: text(attributes.dateFinished) !== null
			};
		},

		/**
		 * This function reads one version with its snapshot.
		 *
		 * @method getVersion
		 * @param {String} token
		 * @param {String} versionId
		 * @returns {Promise<{id: String, docId: String, kind: String, schemaVersion: *, state: String}|null>} The version, or null on 404
		 * @throws {GaiaError} If the answer lacks the id, docId or the snapshot of the version
		 * @public
		 */
		async getVersion(token, versionId) {
			let body;
			try {
				body = await send('docversion get', token, 'GET', `/api/v1/docversion/${encodeURIComponent(versionId)}?include=state`);
			} catch (error) {
				if (error instanceof GaiaError && error.status === 404) {
					return null;
				}
				throw error;
			}
			const data = body?.data;
			if (!data) {
				throw new GaiaError('gaia docversion get answered without data');
			}
			const { stateId, docId } = data.attributes ?? {};
			if (data.id === undefined || data.id === null || docId === undefined || docId === null) {
				throw new GaiaError('gaia docversion get answered without id or docId');
			}
			const included = Array.isArray(body.included)
				? body.included.find((item) => item?.type === 'docversionstate' && stateId !== undefined && stateId !== null && String(item.id) === String(stateId))
				: null;
			if (typeof included?.attributes?.state !== 'string') {
				throw new GaiaError('gaia docversion get answered without its state');
			}
			return {
				id: String(data.id),
				docId: String(docId),
				kind: data.attributes.kind,
				schemaVersion: data.attributes.schemaVersion,
				state: included.attributes.state
			};
		}
	};
}

module.exports = { createGaiaClient, GaiaError };
