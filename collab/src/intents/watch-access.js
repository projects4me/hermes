/**
 * The Gaia checks of a watch (contract §1.11): that Gaia accepts the watch's
 * token, and what the token may read of a doc: its project and AI mode (Gaia
 * Docs D-013). Gaia decides; this module only reads its answers.
 */
const { IntentError } = require('./intent-messages');

const REFUSED_STATUSES = new Set([401, 403, 404]);
/** Gaia's default mode, also for a doc read without one (Gaia Docs D-013, D-014). */
const DEFAULT_AI_MODE = 'asked';

/**
 * @method createWatchAccess
 * @param {Object} options
 * @param {Object} options.gaia Gaia client (createGaiaClient)
 * @returns {{checkToken: Function, readDoc: Function}}
 * @public
 */
function createWatchAccess({ gaia }) {
	return {
		/**
		 * This function checks the token of a `watch`: Gaia must let it list docs. A service token without
		 * `doc.get`, or of a service kind docs do not open to, is refused there.
		 *
		 * @method checkToken
		 * @param {String} token
		 * @returns {Promise<void>}
		 * @throws {IntentError} `unauthenticated` when Gaia refuses the token, `internal` when Gaia fails
		 * @public
		 */
		async checkToken(token) {
			try {
				await gaia.listOneDoc(token);
			} catch (error) {
				if (REFUSED_STATUSES.has(error.status)) {
					throw new IntentError('unauthenticated', 'Token refused');
				}
				throw new IntentError('internal', 'Gaia could not be reached');
			}
		},

		/**
		 * This function reads a doc with the watch's token.
		 *
		 * @method readDoc
		 * @param {String} token
		 * @param {String} docId
		 * @returns {Promise<{projectId: String, aiMode: String}|null>} null when Gaia refuses the read
		 * @throws {Error} When Gaia fails for another reason (the caller keeps what it knew)
		 * @public
		 */
		async readDoc(token, docId) {
			let doc;
			try {
				doc = await gaia.getDoc(token, docId);
			} catch (error) {
				if (REFUSED_STATUSES.has(error.status)) {
					return null;
				}
				throw error;
			}
			const attributes = doc?.data?.attributes ?? {};
			if (attributes.projectId === undefined || attributes.projectId === null) {
				return null;
			}
			const aiMode = typeof attributes.aiMode === 'string' && attributes.aiMode !== '' ? attributes.aiMode : DEFAULT_AI_MODE;
			return { projectId: String(attributes.projectId), aiMode };
		}
	};
}

module.exports = { createWatchAccess, DEFAULT_AI_MODE };
