/**
 * Turns the content of an API write (Markdown or HTML) into a ProseMirror
 * document of the deltos schema (ADR D-041). HTML is read the way the
 * editor reads a paste: what the schema has no place for is left out.
 * Content the schema refuses, or that carries what only the server writes
 * (suggestion marks, proposed blocks), is refused.
 */
const { generateJSON } = require('@tiptap/html');
const { editorExtensions } = require('deltos');
const { editorSchema } = require('../intents/editor-schema');
const { PROPOSED_BLOCK, SUGGESTION_DELETE, SUGGESTION_INSERT } = require('../intents/accepted-view');
const { markdownToHtml } = require('./markdown-html');
const { applyCodeLanguages } = require('./code-languages');
const { WriteRefused } = require('./write-refused');

const SERVER_MARKS = new Set([SUGGESTION_INSERT, SUGGESTION_DELETE]);
const MAX_REASON_LENGTH = 300;

const extensions = editorExtensions();

/**
 * @method serverOnlyPart
 * @param {Node} doc ProseMirror document
 * @returns {String|null} What the document carries that only the server writes, or null
 * @private
 */
function serverOnlyPart(doc) {
	let part = null;
	doc.descendants((node) => {
		if (part !== null) {
			return false;
		}
		if (node.type.name === PROPOSED_BLOCK) {
			part = 'a proposed block';
		} else if (node.marks.some((mark) => SERVER_MARKS.has(mark.type.name))) {
			part = 'a suggestion mark';
		}
		return part === null;
	});
	return part;
}

/**
 * This function converts the content to a checked ProseMirror document.
 *
 * @method toEditorDoc
 * @param {String} format `markdown` or `html`
 * @param {String} content
 * @returns {Node} ProseMirror document
 * @throws {WriteRefused} `invalid_content`, with the reason
 * @public
 */
function toEditorDoc(format, content) {
	const html = format === 'markdown' ? markdownToHtml(content) : content;
	let doc;
	try {
		doc = editorSchema().nodeFromJSON(applyCodeLanguages(generateJSON(html, extensions), html));
		doc.check();
	} catch (error) {
		throw new WriteRefused('invalid_content', String(error.message).slice(0, MAX_REASON_LENGTH));
	}
	const part = serverOnlyPart(doc);
	if (part !== null) {
		throw new WriteRefused('invalid_content', `content must not contain ${part}`);
	}
	return doc;
}

module.exports = { toEditorDoc };
