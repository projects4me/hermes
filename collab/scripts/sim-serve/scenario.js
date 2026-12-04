/**
 * Reads and checks a serve-mode scenario file: the people, and the steps they
 * (and the doc's owner side) take at given times.
 *
 * ```json
 * { "speed": 1, "endAtMs": 5000,
 *   "people": [{"name": "ana"}, {"name": "bo", "canWrite": false}],
 *   "steps": [
 *     {"at": 0, "person": "ana", "do": "connect"},
 *     {"at": 500, "person": "ana", "do": "type", "text": "hello", "offset": 0},
 *     {"at": 900, "person": "ana", "do": "accept", "suggestion": 0},
 *     {"at": 2000, "do": "lock"} ] }
 * ```
 */

/** Actions of a person, and the fields each one needs. */
const PERSON_ACTIONS = Object.freeze({
	connect: [],
	leave: [],
	type: ['text'],
	delete: ['from', 'to'],
	accept: [],
	reject: [],
	resolveNote: [],
	deleteBlock: []
});

/** Actions on the doc itself, with no person. */
const DOC_ACTIONS = Object.freeze({ lock: [], unlock: [], closeRequest: [] });

/**
 * This function checks a scenario and fills its defaults.
 *
 * @method parseScenario
 * @param {Object} raw The parsed JSON
 * @returns {{speed: Number, endAtMs: Number, people: Object[], steps: Object[]}} Steps sorted by time, ties in file order
 * @throws {Error} Naming the first problem
 * @public
 */
function parseScenario(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error('the scenario must be a JSON object');
	}
	const speed = raw.speed === undefined ? 1 : raw.speed;
	if (typeof speed !== 'number' || !(speed > 0)) {
		throw new Error('speed must be a positive number');
	}
	if (!Array.isArray(raw.people) || raw.people.length === 0) {
		throw new Error('people must list at least one person');
	}
	const names = new Set();
	const people = raw.people.map((person) => {
		if (!person || typeof person.name !== 'string' || person.name === '') {
			throw new Error('every person needs a name');
		}
		if (names.has(person.name)) {
			throw new Error(`person ${person.name} is listed twice`);
		}
		names.add(person.name);
		return { name: person.name, canWrite: person.canWrite !== false };
	});
	if (!people.some((person) => person.canWrite)) {
		throw new Error('at least one person must be able to write: the agent needs a writer to save its suggestions');
	}
	if (!Array.isArray(raw.steps)) {
		throw new Error('steps must be a list');
	}
	const steps = raw.steps.map((step, index) => checkStep(step, index, names));
	const endAtMs = raw.endAtMs === undefined ? 0 : raw.endAtMs;
	if (typeof endAtMs !== 'number' || endAtMs < 0) {
		throw new Error('endAtMs must be a number of milliseconds');
	}
	return { speed, endAtMs, people, steps: steps.sort((a, b) => a.at - b.at) };
}

/**
 * @method checkStep
 * @param {Object} step
 * @param {Number} index Position in the file, for the message
 * @param {Set<String>} names Known people
 * @returns {Object}
 * @private
 */
function checkStep(step, index, names) {
	const where = `step ${index}`;
	if (!step || typeof step !== 'object') {
		throw new Error(`${where} must be an object`);
	}
	if (typeof step.at !== 'number' || step.at < 0) {
		throw new Error(`${where}: at must be a number of milliseconds from the start`);
	}
	if (Object.hasOwn(DOC_ACTIONS, step.do)) {
		if (step.person !== undefined) {
			throw new Error(`${where}: ${step.do} acts on the doc, not on a person`);
		}
		return { ...step };
	}
	if (!Object.hasOwn(PERSON_ACTIONS, step.do)) {
		throw new Error(`${where}: unknown action ${JSON.stringify(step.do)}`);
	}
	if (!names.has(step.person)) {
		throw new Error(`${where}: unknown person ${JSON.stringify(step.person)}`);
	}
	for (const field of PERSON_ACTIONS[step.do]) {
		if (step[field] === undefined) {
			throw new Error(`${where}: ${step.do} needs ${field}`);
		}
	}
	return { ...step };
}

module.exports = { parseScenario, PERSON_ACTIONS, DOC_ACTIONS };
