/**
 * Code block languages for an API content write (ADR D-041). On the server
 * `@tiptap/html` parses HTML with zeed-dom, whose elements have no
 * `firstElementChild`, so the code block's own parse rule never reads the
 * `language-…` class of `<pre><code>`. The languages are read from the HTML
 * here and set on the code blocks in document order.
 */
const PRE_PATTERN = /<pre\b([^>]*)>\s*(?:<code\b([^>]*)>)?/gi;
const DIAGRAM_PATTERN = /\bdata-type\s*=\s*["']?diagram\b/i;
const LANGUAGE_PATTERN = /\bclass\s*=\s*["'][^"']*?\blanguage-([A-Za-z0-9_+#.-]{1,40})/;
const MAX_DEPTH = 100;

/**
 * This function lists the language of each code block of the HTML, in
 * document order: null for a block with none. Diagram blocks are not code
 * blocks and are skipped.
 *
 * @method codeLanguages
 * @param {String} html
 * @returns {Array<String|null>}
 * @public
 */
function codeLanguages(html) {
	const languages = [];
	for (const [, preAttributes, codeAttributes = ''] of html.matchAll(PRE_PATTERN)) {
		if (!DIAGRAM_PATTERN.test(preAttributes)) {
			languages.push(LANGUAGE_PATTERN.exec(codeAttributes)?.[1].toLowerCase() ?? null);
		}
	}
	return languages;
}

/**
 * @method codeBlocksOf
 * @param {Object} node ProseMirror JSON
 * @param {Object[]} found Collected into, in document order
 * @param {Number} depth
 * @returns {Object[]}
 * @private
 */
function codeBlocksOf(node, found = [], depth = 0) {
	if (depth > MAX_DEPTH || !node || typeof node !== 'object') {
		return found;
	}
	if (node.type === 'codeBlock') {
		found.push(node);
	}
	for (const child of Array.isArray(node.content) ? node.content : []) {
		codeBlocksOf(child, found, depth + 1);
	}
	return found;
}

/**
 * This function sets the HTML's code block languages on the parsed JSON.
 * When the counts differ (the parse dropped or split a block) nothing is
 * set: a code block without its language is better than one with another
 * block's.
 *
 * @method applyCodeLanguages
 * @param {Object} json ProseMirror JSON of the parsed HTML, changed in place
 * @param {String} html The HTML it was parsed from
 * @returns {Object} json
 * @public
 */
function applyCodeLanguages(json, html) {
	const blocks = codeBlocksOf(json);
	const languages = codeLanguages(html);
	if (blocks.length === languages.length) {
		blocks.forEach((block, index) => {
			if (languages[index] !== null) {
				block.attrs = { ...block.attrs, language: languages[index] };
			}
		});
	}
	return json;
}

module.exports = { codeLanguages, applyCodeLanguages };
