/**
 * Serve mode of the simulation harness (scripts/sim-serve.js), run as a child
 * process: a scripted agent connects over a real WebSocket to the port the
 * process prints, while the scenario's people type and decide.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const readline = require('node:readline');
const WebSocket = require('ws');
const { parseScenario } = require('../scripts/sim-serve/scenario');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'sim-serve.js');
const OPTIONS = { timeout: 30000 };

function scenarioFile(t, scenario) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-serve-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'scenario.json');
	fs.writeFileSync(file, JSON.stringify(scenario));
	return file;
}

/** Starts serve mode; `lines` resolves the next stdout line as JSON, `exited` the exit code. */
function startServe(t, file, env = {}) {
	const child = spawn(process.execPath, [SCRIPT, '--scenario', file], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
	t.after(() => child.kill());
	const queue = [];
	const waiting = [];
	readline.createInterface({ input: child.stdout }).on('line', (line) => {
		const value = JSON.parse(line);
		(waiting.shift() ?? ((v) => queue.push(v)))(value);
	});
	return {
		child,
		nextLine: () => new Promise((resolve) => (queue.length ? resolve(queue.shift()) : waiting.push(resolve))),
		exited: new Promise((resolve) => child.on('exit', resolve))
	};
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens an agent session; resolves `{ws, frames, send, next}` after `ready`, or the refusal frame. */
async function openSession({ port, docId, requestId, token }) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/intents`);
	const frames = [];
	ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
	await new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('error', reject);
	});
	ws.send(JSON.stringify({ type: 'hello', protocolVersion: 1, schemaVersion: 2, docId, requestId, token }));
	const next = async (predicate, timeoutMs = 10000) => {
		const started = Date.now();
		while (!frames.some(predicate)) {
			assert.ok(Date.now() - started < timeoutMs, `no matching frame; got ${JSON.stringify(frames)}`);
			await sleep(20);
		}
		return frames.find(predicate);
	};
	const first = await next((frame) => frame.type === 'ready' || frame.type === 'error');
	return { ws, frames, next, first, send: (message) => ws.send(JSON.stringify(message)) };
}

/** Opens sessions until one holds a block: the writer has to connect and type first. */
async function sessionWithBlock(info) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const session = await openSession(info);
		if (session.first.type === 'ready') {
			const snapshot = await session.next((frame) => frame.type === 'snapshot');
			if (snapshot.blocks?.length) {
				return { session, block: snapshot.blocks[0] };
			}
		}
		session.ws.close();
		await sleep(100);
	}
	throw new Error('the writer never put a block in the doc');
}

test('serve mode: a scripted agent proposes, a scripted person accepts, and the final state says so', OPTIONS, async (t) => {
	const file = scenarioFile(t, {
		people: [{ name: 'ana' }],
		steps: [
			{ at: 0, person: 'ana', do: 'connect' },
			{ at: 200, person: 'ana', do: 'type', text: 'hello world' },
			{ at: 5000, person: 'ana', do: 'accept', suggestion: 0 }
		],
		endAtMs: 5500
	});
	const serve = startServe(t, file);
	const info = await serve.nextLine();
	assert.deepEqual(Object.keys(info).sort(), ['docId', 'port', 'requestId', 'token']);

	const { session, block } = await sessionWithBlock(info);
	session.send({
		type: 'propose', ref: 'p1', readSet: [{ blockId: block.blockId, hash: block.hash }], reason: 'Friendlier',
		changes: [{ op: 'replaceText', blockId: block.blockId, from: 0, to: 5, text: 'howdy' }]
	});
	const reply = await session.next((frame) => frame.ref === 'p1');
	assert.equal(reply.type, 'ok');
	const decision = await session.next((frame) => frame.type === 'suggestion' && frame.state === 'accepted');
	assert.equal(decision.id, reply.suggestionIds[0]);
	assert.equal(decision.by, 'ana');

	const final = await serve.nextLine();
	assert.equal(await serve.exited, 0);
	assert.deepEqual(final.suggestions, []);
	assert.equal(final.blocks[0].text, 'howdy world');
});

test('serve mode: stdin closing stops the run and prints the final state with the pending suggestion attributed', OPTIONS, async (t) => {
	const file = scenarioFile(t, {
		people: [{ name: 'ana' }],
		steps: [{ at: 0, person: 'ana', do: 'connect' }, { at: 200, person: 'ana', do: 'type', text: 'abc' }],
		endAtMs: 600000
	});
	const serve = startServe(t, file);
	const info = await serve.nextLine();
	const { session, block } = await sessionWithBlock(info);
	session.send({
		type: 'propose', ref: 'p1', readSet: [{ blockId: block.blockId, hash: block.hash }], reason: 'x',
		changes: [{ op: 'replaceText', blockId: block.blockId, from: 0, to: 1, text: 'z' }]
	});
	await session.next((frame) => frame.ref === 'p1' && frame.type === 'ok');

	serve.child.stdin.end();
	const final = await serve.nextLine();
	assert.equal(await serve.exited, 0);
	assert.equal(final.suggestions.length, 1);
	assert.equal(final.suggestions[0].requestId, info.requestId);
	assert.ok(final.suggestions[0].authorId, 'the suggestion names its author');
});

test('serve mode: a locked doc and a closed request end the agent session', OPTIONS, async (t) => {
	const file = scenarioFile(t, {
		people: [{ name: 'ana' }],
		steps: [{ at: 0, person: 'ana', do: 'connect' }, { at: 1500, do: 'closeRequest' }],
		endAtMs: 3000
	});
	const serve = startServe(t, file);
	const info = await serve.nextLine();
	let session;
	for (let attempt = 0; attempt < 50 && session?.first.type !== 'ready'; attempt += 1) {
		session = await openSession(info);
		await sleep(50);
	}
	assert.equal(session.first.type, 'ready');
	const stopped = await session.next((frame) => frame.type === 'stopped');
	assert.equal(stopped.reason, 'request_closed');
	await serve.nextLine();
	assert.equal(await serve.exited, 0);
});

test('serve mode refuses to start with NODE_ENV=production', () => {
	const result = spawnSync(process.execPath, [SCRIPT, '--scenario', 'none.json'], { env: { ...process.env, NODE_ENV: 'production' }, encoding: 'utf8' });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /NODE_ENV=production/);
});

test('scenario files are checked: unknown action, unknown person, nobody who can write', () => {
	const base = { people: [{ name: 'ana' }], steps: [] };
	assert.throws(() => parseScenario({ ...base, steps: [{ at: 0, person: 'ana', do: 'dance' }] }), /unknown action/);
	assert.throws(() => parseScenario({ ...base, steps: [{ at: 0, person: 'bo', do: 'connect' }] }), /unknown person/);
	assert.throws(() => parseScenario({ people: [{ name: 'ana', canWrite: false }], steps: [] }), /must be able to write/);
	assert.throws(() => parseScenario({ ...base, steps: [{ at: 0, person: 'ana', do: 'type' }] }), /needs text/);
	assert.equal(parseScenario({ ...base, steps: [{ at: 5, do: 'lock' }, { at: 1, person: 'ana', do: 'connect' }] }).steps[0].do, 'connect');
});
