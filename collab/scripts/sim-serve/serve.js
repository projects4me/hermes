/**
 * Serve mode of the collab simulation harness: a real collab server on a
 * loopback port with a stub Gaia (one doc, a Docassist request naming an agent
 * user), and scripted people who act on the real clock. An agent in another
 * process connects to `/intents` with the token it is given.
 */
globalThis.crypto ??= require('node:crypto').webcrypto;

const { randomBytes } = require('node:crypto');
const { createCollabServer } = require('../../src/collab-server');
const { buildDocView } = require('../../src/intents/doc-view');
const { documentNameOf } = require('../../src/access');
const { startStubGaia, WRITER, READER } = require('../../tests/support/stub-gaia');
const { ScriptedPerson } = require('./person');
const { DOC_ACTIONS } = require('./scenario');

const LOOPBACK = '127.0.0.1';
const SECRET = 'sim-serve-secret';
const AGENT_USER_ID = 'agent-sim';
const REQUEST_ID = 'req-sim';

/**
 * This function starts the server, the stub Gaia and the people of a scenario.
 * The people are not connected until their steps say so.
 *
 * @method startServe
 * @param {Object} scenario As returned by `parseScenario`
 * @param {Object} [options]
 * @param {String} [options.docId] The doc (default `doc-sim`)
 * @param {Object} [options.logger] Receives the server's errors (default: stderr)
 * @returns {Promise<Object>} `{ready, run(), finalState(), close()}`; `ready` is `{port, docId, requestId, token}`
 * @public
 */
async function startServe(scenario, { docId = 'doc-sim', logger } = {}) {
	const gaia = await startStubGaia();
	const token = randomBytes(24).toString('hex');
	gaia.addDoc(docId, { projectId: 'project-1' });
	gaia.addUser(token, { id: AGENT_USER_ID, permissions: { 'doc.get': 1 } });
	for (const { name, canWrite } of scenario.people) {
		gaia.addUser(name, { id: name, permissions: canWrite ? WRITER : READER });
	}
	const requester = scenario.people.find((person) => person.canWrite).name;
	gaia.addAssist(REQUEST_ID, { docId, agentUserId: AGENT_USER_ID, requestedBy: requester });

	const errorLog = logger ?? { error: (message) => process.stderr.write(`${message}\n`), info() {} };
	const server = createCollabServer({ gaiaUrl: gaia.url, port: 0, address: LOOPBACK, secret: SECRET, logger: errorLog });
	await server.listen(0);
	const { port } = server.address;
	const documentName = documentNameOf(docId);
	const people = new Map(scenario.people.map(({ name }) => [name, new ScriptedPerson({
		name, url: `ws://${LOOPBACK}:${port}`, documentName
	})]));

	/** Gaia's internal access call to the server, as Gaia makes it when a doc or request changes. */
	const notify = (reason) => fetch(`http://${LOOPBACK}:${port}/internal/docs/${docId}/access`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-collab-secret': SECRET },
		body: JSON.stringify({ reason })
	});

	const docSteps = {
		lock: () => {
			gaia.lockDoc(docId, true);
			return notify('locked');
		},
		unlock: () => {
			gaia.lockDoc(docId, false);
			return notify('unlocked');
		},
		closeRequest: () => {
			gaia.assists.set(REQUEST_ID, { ...gaia.assists.get(REQUEST_ID), status: 'completed', dateFinished: new Date().toISOString() });
			return notify('access');
		}
	};

	async function perform(step) {
		if (Object.hasOwn(DOC_ACTIONS, step.do)) {
			await docSteps[step.do]();
		} else if (step.do === 'connect') {
			await people.get(step.person).connect();
		} else if (people.get(step.person).provider) {
			await people.get(step.person)[step.do](step);
		} else {
			process.stderr.write(`skipped ${step.do} for ${step.person}: not connected
`);
		}
	}

	/**
	 * Runs the steps at their times (divided by `speed`), then waits for `endAtMs`.
	 *
	 * @param {Function} [stopped] True once the run was cancelled
	 */
	async function run(stopped = () => false) {
		const started = Date.now();
		const wait = async (atMs) => {
			const remaining = atMs / scenario.speed - (Date.now() - started);
			if (remaining > 0) {
				await new Promise((resolve) => setTimeout(resolve, remaining));
			}
		};
		for (const step of scenario.steps) {
			await wait(step.at);
			if (stopped()) {
				return;
			}
			await perform(step);
		}
		await wait(scenario.endAtMs);
	}

	/** The server's doc as the agent's view builds it: blocks, suggestions with attribution, and notes. */
	function finalState() {
		const document = server.documents.get(documentName);
		return document ? buildDocView(document) : { blocks: [], suggestions: [], notes: [] };
	}

	async function close() {
		for (const person of people.values()) {
			person.leave();
		}
		await server.destroy();
		await gaia.close();
	}

	return { ready: { port, docId, requestId: REQUEST_ID, token }, run, finalState, close };
}

module.exports = { startServe };
