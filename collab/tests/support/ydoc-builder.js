/**
 * Builds Y.Docs for tests the way y-prosemirror stores editor content: block
 * elements in the `default` fragment, text as Y.XmlText with marks as text
 * attributes.
 */
const Y = require('yjs');
const { EDITOR_FIELD } = require('deltos');

/**
 * A run of text with marks, e.g. text('new', { suggestionInsert: { id: 's_1' } }).
 */
function text(content, marks = {}) {
	return { text: content, marks };
}

function element(name, attrs = {}, children = []) {
	const node = new Y.XmlElement(name);
	for (const [key, value] of Object.entries(attrs)) {
		node.setAttribute(key, value);
	}
	const runs = children.filter((child) => typeof child === 'string' || (child && child.text !== undefined));
	if (runs.length > 0) {
		const xmlText = new Y.XmlText();
		node.insert(0, [xmlText]);
		node._pendingRuns = runs;
		node._xmlText = xmlText;
	} else {
		node.insert(0, children);
	}
	return node;
}

function fillText(node) {
	if (node._pendingRuns) {
		let offset = 0;
		for (const run of node._pendingRuns) {
			const { text: content, marks } = typeof run === 'string' ? { text: run, marks: {} } : run;
			node._xmlText.insert(offset, content, marks);
			offset += content.length;
		}
		delete node._pendingRuns;
	}
	for (const child of node.toArray()) {
		if (child instanceof Y.XmlElement) {
			fillText(child);
		}
	}
}

function ydocWith(...blocks) {
	const ydoc = new Y.Doc();
	const fragment = ydoc.getXmlFragment(EDITOR_FIELD);
	fragment.insert(0, blocks);
	blocks.forEach(fillText);
	return ydoc;
}

module.exports = { element, text, ydocWith };
