/**
 * Edits a person's Y.Doc the way the editor would, without a browser or a
 * ProseMirror view: the editor fragment (`default`) holds paragraphs with
 * plain text. Positions are offsets into the doc's text, with the
 * paragraphs joined by one `\n` each.
 */
const Y = require('yjs');

const FRAGMENT = 'default';

function fragmentOf(ydoc) {
	return ydoc.getXmlFragment(FRAGMENT);
}

/** The paragraphs' XmlText, creating one if the paragraph has none. */
function textOf(paragraph) {
	const found = paragraph.toArray().find((child) => child instanceof Y.XmlText);
	if (found) {
		return found;
	}
	const text = new Y.XmlText();
	paragraph.insert(paragraph.length, [text]);
	return text;
}

function newParagraph(content) {
	const paragraph = new Y.XmlElement('paragraph');
	const text = new Y.XmlText();
	if (content) {
		text.insert(0, content);
	}
	paragraph.insert(0, [text]);
	return paragraph;
}

/**
 * This function returns the doc as plain text: paragraphs joined by `\n`.
 *
 * @method contentOf
 * @param {Y.Doc} ydoc
 * @returns {String}
 * @public
 */
function contentOf(ydoc) {
	return fragmentOf(ydoc).toArray()
		.map((block) => block.toArray().map((child) => (child instanceof Y.XmlText ? child.toString() : '')).join(''))
		.join('\n');
}

/**
 * This function finds the paragraph holding a text offset.
 *
 * @method locate
 * @param {Y.XmlFragment} fragment
 * @param {Number} at Offset into the doc's text
 * @returns {Object} `{index, offset}`: paragraph index and offset inside it
 * @private
 */
function locate(fragment, at) {
	const blocks = fragment.toArray();
	let start = 0;
	for (let index = 0; index < blocks.length; index += 1) {
		const length = textOf(blocks[index]).length;
		if (at <= start + length) {
			return { index, offset: at - start };
		}
		start += length + 1;
	}
	const last = blocks.length - 1;
	return { index: last, offset: textOf(blocks[last]).length };
}

/**
 * This function types text at an offset. A `\n` in the text splits the
 * paragraph, as Enter does.
 *
 * @method typeText
 * @param {Y.Doc} ydoc
 * @param {String} text
 * @param {Number} [at] Offset into the doc's text; the end when omitted
 * @public
 */
function typeText(ydoc, text, at) {
	const fragment = fragmentOf(ydoc);
	ydoc.transact(() => {
		if (fragment.length === 0) {
			fragment.insert(0, [newParagraph('')]);
		}
		const length = contentOf(ydoc).length;
		let { index, offset } = locate(fragment, Math.min(Math.max(0, at ?? length), length));
		const [first, ...rest] = text.split('\n');
		textOf(fragment.get(index)).insert(offset, first);
		offset += first.length;
		for (const line of rest) {
			const current = textOf(fragment.get(index));
			const tail = current.toString().slice(offset);
			if (tail) {
				current.delete(offset, tail.length);
			}
			fragment.insert(index + 1, [newParagraph(line + tail)]);
			index += 1;
			offset = line.length;
		}
	});
}

/**
 * This function deletes the text between two offsets; a range across
 * paragraphs joins them, as Backspace does.
 *
 * @method deleteText
 * @param {Y.Doc} ydoc
 * @param {Number} from
 * @param {Number} to
 * @public
 */
function deleteText(ydoc, from, to) {
	const fragment = fragmentOf(ydoc);
	const length = contentOf(ydoc).length;
	const start = Math.min(Math.max(0, Math.min(from, to)), length);
	const end = Math.min(Math.max(0, Math.max(from, to)), length);
	if (start === end || fragment.length === 0) {
		return;
	}
	ydoc.transact(() => {
		const first = locate(fragment, start);
		const last = locate(fragment, end);
		const firstText = textOf(fragment.get(first.index));
		if (first.index === last.index) {
			firstText.delete(first.offset, last.offset - first.offset);
			return;
		}
		const lastText = textOf(fragment.get(last.index));
		const tail = lastText.toString().slice(last.offset);
		firstText.delete(first.offset, firstText.length - first.offset);
		if (tail) {
			firstText.insert(first.offset, tail);
		}
		fragment.delete(first.index + 1, last.index - first.index);
	});
}

module.exports = { FRAGMENT, contentOf, typeText, deleteText };
