/**
 * Seeded random numbers for the simulation (mulberry32): the same seed gives
 * the same run, so a failing seed can be replayed.
 */

/**
 * This function returns a random seed for a run that was not given one.
 *
 * @method randomSeed
 * @returns {Number} Unsigned 32-bit seed
 * @public
 */
function randomSeed() {
	return Math.floor(Math.random() * 0x100000000) >>> 0;
}

/**
 * This function returns a seeded random source.
 *
 * @method createRandom
 * @param {Number} seed Unsigned 32-bit seed
 * @returns {Object} `{seed, next, int, pick, chance}`
 * @public
 */
function createRandom(seed) {
	let state = seed >>> 0;

	/** A float in [0, 1). */
	function next() {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
	}

	return {
		seed,
		next,
		/** An integer in [min, max]. */
		int(min, max) {
			return min + Math.floor(next() * (max - min + 1));
		},
		/** One item of a non-empty array. */
		pick(items) {
			return items[Math.floor(next() * items.length)];
		},
		/** True with the given probability. */
		chance(probability) {
			return next() < probability;
		}
	};
}

module.exports = { createRandom, randomSeed };
