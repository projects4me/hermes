/**
 * A Gaia doc's AI mode (Gaia Docs D-013, D-014): how it is read and which
 * modes let Clio act unprompted. Shared by watches (§1.11) and observe
 * sessions (§1.12).
 */

/** Gaia's default mode, also for a doc read without one (Gaia Docs D-013, D-014). */
const DEFAULT_AI_MODE = 'asked';
/** The AI modes in which Clio may act unprompted (Gaia Docs D-013): watches ping and observe sessions open (§1.11, §1.12). */
const PROACTIVE_MODES = new Set(['mine', 'everywhere']);

/**
 * @method aiModeOf
 * @param {Object} doc A Gaia doc resource, as `GET /api/v1/doc/<id>` returns it
 * @returns {String} The doc's `aiMode`, `asked` when it has none
 * @public
 */
function aiModeOf(doc) {
	const aiMode = doc?.data?.attributes?.aiMode;
	return typeof aiMode === 'string' && aiMode !== '' ? aiMode : DEFAULT_AI_MODE;
}

module.exports = { aiModeOf, DEFAULT_AI_MODE, PROACTIVE_MODES };
