/**
 * Canonical JSON (contract §1.4): object keys sorted, no whitespace. Two
 * values that are equal as JSON give the same string whatever the key order,
 * so it is the input of the read-set hash and the equality test of the diff.
 */

/**
 * This function serializes a JSON value with its object keys sorted and no
 * whitespace. As in JSON.stringify, object properties whose value is
 * undefined are left out.
 *
 * @method canonicalJson
 * @param {*} value
 * @returns {String}
 * @public
 */
function canonicalJson(value) {
	if (Array.isArray(value)) {
		return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
	}
	if (value !== null && typeof value === 'object') {
		const members = Object.keys(value)
			.sort()
			.filter((key) => value[key] !== undefined)
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
		return `{${members.join(',')}}`;
	}
	return JSON.stringify(value);
}

module.exports = { canonicalJson };
