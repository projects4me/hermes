/**
 * Markdown to HTML for an API content write (ADR D-041): CommonMark plus
 * tables and strikethrough (markdown-it's default preset), raw HTML escaped,
 * and fences rendered as the deltos schema reads them: a fence in a diagram
 * language becomes a diagram block, any other a code block.
 */
const MarkdownIt = require('markdown-it');
const { DIAGRAM_LANGUAGES } = require('deltos');

const markdown = new MarkdownIt({ html: false, linkify: false });
const escapeHtml = markdown.utils.escapeHtml;

/**
 * This function renders a fence. The text loses the newline that ends every
 * fence, so the block holds the source as written.
 *
 * @method renderFence
 * @param {Object[]} tokens
 * @param {Number} index
 * @returns {String}
 * @private
 */
function renderFence(tokens, index) {
	const token = tokens[index];
	const language = token.info.trim().split(/\s+/)[0].toLowerCase();
	const text = escapeHtml(token.content.replace(/\n$/, ''));
	if (DIAGRAM_LANGUAGES.includes(language)) {
		return `<pre data-type="diagram" data-language="${escapeHtml(language)}">${text}</pre>\n`;
	}
	const languageClass = language === '' ? '' : ` class="language-${escapeHtml(language)}"`;
	return `<pre><code${languageClass}>${text}</code></pre>\n`;
}

markdown.renderer.rules.fence = renderFence;

/**
 * @method markdownToHtml
 * @param {String} source Markdown
 * @returns {String} HTML
 * @public
 */
function markdownToHtml(source) {
	return markdown.render(source);
}

module.exports = { markdownToHtml };
