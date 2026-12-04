/**
 * The Deltos editor schema as a ProseMirror schema (contract Part 2), built
 * once and shared by the readers and writers of agent content.
 */
const { getSchema } = require('@tiptap/core');
const { editorExtensions } = require('deltos');

let schema = null;

/**
 * This function returns the Deltos editor schema, built on first use.
 *
 * @method editorSchema
 * @returns {Object} ProseMirror schema
 * @public
 */
function editorSchema() {
	if (schema === null) {
		schema = getSchema(editorExtensions());
	}
	return schema;
}

module.exports = { editorSchema };
