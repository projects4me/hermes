/**
 * What a person's editor does to a doc for a decision: accept or reject a
 * suggestion, resolve a note, delete a block. Each works on the person's
 * synced Y.Doc, the way the Docs editor would (marks removed or text removed,
 * proposed blocks unwrapped or removed), so the server sees a real decision.
 */
const Y = require('yjs');
const { EDITOR_FIELD } = require('deltos');
const { buildDocView } = require('../../src/intents/doc-view');

const PROPOSED_BLOCK = 'proposedBlock';
const INSERT_MARK = 'suggestionInsert';
const DELETE_MARK = 'suggestionDelete';

/**
 * This function picks an id from a list: by the id itself, or by position
 * (a number, 0 by default).
 *
 * @method pick
 * @param {String[]} ids
 * @param {String|Number|undefined} selector
 * @returns {String|undefined}
 * @private
 */
function pick(ids, selector = 0) {
	return typeof selector === 'number' ? ids[selector] : ids.find((id) => id === selector);
}

/**
 * Unwraps (children take its place) or removes a top-level proposed block.
 *
 * @method settleProposedBlock
 * @param {Y.XmlFragment} fragment
 * @param {String} id Suggestion id
 * @param {Boolean} accept
 * @returns {Boolean} Whether there was one
 * @private
 */
function settleProposedBlock(fragment, id, accept) {
	const index = fragment.toArray().findIndex((node) => node.nodeName === PROPOSED_BLOCK && node.getAttribute('id') === id);
	if (index < 0) {
		return false;
	}
	const wrapper = fragment.get(index);
	const unwrap = (wrapper.getAttribute('op') === 'delete') !== accept;
	const children = unwrap ? wrapper.toArray().map((child) => child.clone()) : [];
	fragment.delete(index, 1);
	if (children.length > 0) {
		fragment.insert(index, children);
	}
	return true;
}

/**
 * Settles the marked runs of one text, from the end so offsets stay valid.
 *
 * @method settleText
 * @param {Y.XmlText} xmlText
 * @param {String} id
 * @param {Boolean} accept
 * @returns {Boolean} Whether a run was found
 * @private
 */
function settleText(xmlText, id, accept) {
	const runs = [];
	let offset = 0;
	for (const { insert, attributes = {} } of xmlText.toDelta()) {
		const length = typeof insert === 'string' ? insert.length : 1;
		// y-prosemirror stores a mark under `name` or, for marks that may overlap, `name--<hash>`.
		for (const [key, value] of Object.entries(attributes)) {
			const mark = key.split('--')[0];
			if ((mark === INSERT_MARK || mark === DELETE_MARK) && value && value.id === id) {
				runs.push({ mark, key, offset, length });
			}
		}
		offset += length;
	}
	for (const { mark, key, offset: from, length } of runs.reverse()) {
		const keep = (mark === INSERT_MARK) === accept;
		if (keep) {
			xmlText.format(from, length, { [key]: null });
		} else {
			xmlText.delete(from, length);
		}
	}
	return runs.length > 0;
}

/**
 * @method settleMarks
 * @param {Y.XmlElement|Y.XmlFragment} parent
 * @param {String} id
 * @param {Boolean} accept
 * @returns {Boolean}
 * @private
 */
function settleMarks(parent, id, accept) {
	let found = false;
	for (const child of parent.toArray()) {
		if (child instanceof Y.XmlText) {
			found = settleText(child, id, accept) || found;
		} else if (child instanceof Y.XmlElement && child.nodeName !== PROPOSED_BLOCK) {
			found = settleMarks(child, id, accept) || found;
		}
	}
	return found;
}

/**
 * This function accepts or rejects one pending suggestion.
 *
 * @method decideSuggestion
 * @param {Y.Doc} ydoc
 * @param {String|Number} [selector] Suggestion id, or its position among the pending ones (default 0)
 * @param {Boolean} accept
 * @returns {Boolean} False when there was no such suggestion
 * @public
 */
function decideSuggestion(ydoc, selector, accept) {
	const id = pick(buildDocView(ydoc).suggestions.map((suggestion) => suggestion.id), selector);
	if (id === undefined) {
		return false;
	}
	const fragment = ydoc.getXmlFragment(EDITOR_FIELD);
	ydoc.transact(() => {
		if (!settleProposedBlock(fragment, id, accept)) {
			settleMarks(fragment, id, accept);
		}
	});
	return true;
}

/**
 * This function resolves one note.
 *
 * @method resolveNote
 * @param {Y.Doc} ydoc
 * @param {String|Number} [selector] Note id, or its position in the list (default 0)
 * @returns {Boolean} False when there was no such note
 * @public
 */
function resolveNote(ydoc, selector) {
	const id = pick(buildDocView(ydoc).notes.map((note) => note.id), selector);
	const note = id === undefined ? undefined : ydoc.getMap('notes').get(id);
	if (!(note instanceof Y.Map)) {
		return false;
	}
	ydoc.transact(() => note.set('state', 'resolved'));
	return true;
}

/**
 * This function deletes one top-level block.
 *
 * @method deleteBlock
 * @param {Y.Doc} ydoc
 * @param {String|Number} [selector] Block id, or its position among the blocks (default 0)
 * @returns {Boolean} False when there was no such block
 * @public
 */
function deleteBlock(ydoc, selector) {
	const view = buildDocView(ydoc).blocks.filter((block) => block.parentId === null);
	const id = pick(view.map((block) => block.blockId), selector);
	const fragment = ydoc.getXmlFragment(EDITOR_FIELD);
	const index = fragment.toArray().findIndex((node) => node.nodeName !== PROPOSED_BLOCK && node.getAttribute('blockId') === id);
	if (id === undefined || index < 0) {
		return false;
	}
	ydoc.transact(() => fragment.delete(index, 1));
	return true;
}

module.exports = { decideSuggestion, resolveNote, deleteBlock };
