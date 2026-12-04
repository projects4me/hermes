/**
 * Collab simulation harness, serve mode (`npm run sim:serve -- --scenario <file>`).
 * Starts the collab server on 127.0.0.1 with a stub Gaia, prints one JSON line
 * `{port, docId, requestId, token}` when ready, runs the scenario's scripted
 * people, then prints the final doc as one JSON line and exits. Closing stdin
 * stops it early. See ../docs/sim-serve.md.
 */
const fs = require('node:fs');
const { parseScenario } = require('./sim-serve/scenario');
const { startServe } = require('./sim-serve/serve');

function fail(message) {
	process.stderr.write(`sim:serve: ${message}\n`);
	process.exit(1);
}

function scenarioPath(argv) {
	const index = argv.indexOf('--scenario');
	return index >= 0 ? argv[index + 1] : undefined;
}

async function main() {
	if (process.env.NODE_ENV === 'production') {
		fail('refusing to start with NODE_ENV=production');
	}
	const file = scenarioPath(process.argv.slice(2));
	if (!file) {
		fail('usage: npm run sim:serve -- --scenario <file>');
	}
	let scenario;
	try {
		scenario = parseScenario(JSON.parse(fs.readFileSync(file, 'utf8')));
	} catch (error) {
		fail(`scenario ${file}: ${error.message}`);
	}

	const serve = await startServe(scenario);
	let stop = false;
	process.stdin.on('end', () => {
		stop = true;
		finish();
	});
	process.stdin.resume();

	let finished = false;
	async function finish() {
		if (finished) {
			return;
		}
		finished = true;
		process.stdout.write(`${JSON.stringify(serve.finalState())}\n`);
		await serve.close();
		process.exit(process.exitCode ?? 0);
	}

	process.stdout.write(`${JSON.stringify(serve.ready)}\n`);
	try {
		await serve.run(() => stop);
	} catch (error) {
		process.stderr.write(`sim:serve: scenario failed (${error.message})\n`);
		process.exitCode = 1;
	}
	await finish();
}

main().catch((error) => fail(error.message));
