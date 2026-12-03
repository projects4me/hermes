#!/usr/bin/env node
/**
 * Compares Gaia's schedule registry export (docs/generated/schedules.json)
 * with the Hermes schedule allowlist (D-031), and exits non-zero when they
 * drift: a name only on one side, or a different interval.
 *
 * Usage: node scripts/check-schedule-registry.js <path-or-url-to-schedules.json>
 */
const fs = require('fs');
const { SCHEDULE_ALLOWLIST } = require('../src/contract/schedules');

/**
 * Returns the list of differences between the registry and the allowlist.
 *
 * @method compareSchedules
 * @param {Array<{name: String, interval: Number}>} registry Parsed schedules.json
 * @param {Object<String, {intervalSeconds: Number}>} [allowlist] Hermes allowlist
 * @returns {Array<String>} Empty when they match
 */
function compareSchedules(registry, allowlist = SCHEDULE_ALLOWLIST) {
	const lines = [];
	const gaia = new Map(registry.map((entry) => [entry.name, entry.interval]));
	for (const name of [...gaia.keys()].filter((n) => !Object.hasOwn(allowlist, n)).sort()) {
		lines.push(`SCHEDULE_ALLOWLIST: missing in Hermes: ${name}`);
	}
	for (const name of Object.keys(allowlist).sort()) {
		if (!gaia.has(name)) {
			lines.push(`SCHEDULE_ALLOWLIST: extra in Hermes (not in Gaia registry): ${name}`);
		} else if (gaia.get(name) !== allowlist[name].intervalSeconds) {
			lines.push(`SCHEDULE_ALLOWLIST: interval of ${name} differs: Gaia ${gaia.get(name)}s, Hermes ${allowlist[name].intervalSeconds}s`);
		}
	}
	return lines;
}

async function load(source) {
	if (/^https?:\/\//.test(source)) {
		const response = await fetch(source);
		if (!response.ok) {
			throw new Error(`GET ${source} failed: ${response.status}`);
		}
		return response.json();
	}
	return JSON.parse(fs.readFileSync(source, 'utf8'));
}

async function main(argv) {
	if (!argv[0]) {
		console.error('usage: check-schedule-registry.js <path-or-url-to-schedules.json>');
		return 2;
	}
	const differences = compareSchedules(await load(argv[0]));
	if (differences.length) {
		console.error(differences.join('\n'));
		console.error('Hermes schedule allowlist and Gaia schedule registry differ.');
		return 1;
	}
	console.log('Hermes schedule allowlist matches the Gaia schedule registry.');
	return 0;
}

if (require.main === module) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => { console.error(error.message); process.exit(2); }
	);
}

module.exports = { compareSchedules };
