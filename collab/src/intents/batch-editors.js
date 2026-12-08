/**
 * The people whose updates touched each block during one `changes` batch
 * (contract §1.7 `by`, D-037), collected from a doc's editor fragment while
 * started.
 */
const { EDITOR_FIELD } = require('deltos');
const { observePersonTouches } = require('./block-touches');

class BatchEditors {
	/**
	 * @param {Y.Doc} document
	 */
	constructor(document) {
		this.fragment = document.getXmlFragment(EDITOR_FIELD);
		this.editors = new Map();
		this.unobserve = null;
	}

	/**
	 * @method start
	 * @public
	 */
	start() {
		if (this.unobserve === null) {
			this.unobserve = observePersonTouches(this.fragment, (userId, blockIds) => this.add(userId, blockIds));
		}
	}

	/**
	 * @method stop
	 * @public
	 */
	stop() {
		if (this.unobserve !== null) {
			this.unobserve();
			this.unobserve = null;
		}
		this.clear();
	}

	/**
	 * @method add
	 * @param {String} userId
	 * @param {Array<String>} blockIds
	 * @private
	 */
	add(userId, blockIds) {
		for (const blockId of blockIds) {
			if (!this.editors.has(blockId)) {
				this.editors.set(blockId, new Set());
			}
			this.editors.get(blockId).add(userId);
		}
	}

	/**
	 * @method of
	 * @param {String} blockId
	 * @returns {Array<String>} The block's editors in this batch, in first-touch order
	 * @public
	 */
	of(blockId) {
		return [...(this.editors.get(blockId) ?? [])];
	}

	/**
	 * @method clear
	 * @public
	 */
	clear() {
		this.editors.clear();
	}
}

module.exports = { BatchEditors };
