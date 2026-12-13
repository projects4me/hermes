/**
 * Collab simulation harness: scripted people edit one doc through the real
 * collab server, on a fake clock, over an in-process network with seeded
 * jitter, against the stub Gaia. See README.md in this folder.
 */
// The browser provider reads a global Web Crypto when it loads; Node 18 has none.
globalThis.crypto ??= require('node:crypto').webcrypto;

const { Readable } = require('node:stream');
const { createCollabServer } = require('../../../src/collab-server');
const { documentNameOf } = require('../../../src/access');
const { Clock } = require('./clock');
const { Network } = require('./network');
const { SimGaia, GAIA_URL } = require('./gaia');
const { Person } = require('./person');
const { createRandom, randomSeed } = require('./random');

const SECRET = 'sim-secret';

/** Real time one wait may take before the run is called stuck (a bug in the harness or the server). */
const MAX_REAL_MS = 8000;

/**
 * One simulation: a server, its Gaia, its network, its clock and the actors.
 *
 * @class Sim
 * @public
 */
class Sim {
	/**
	 * @param {Object} t The `node:test` test context (for its diagnostics and cleanup)
	 * @param {Object} options See `createSim`
	 */
	constructor(t, { seed, docId, latencyMs, gaiaLatencyMs, timings, maxSettleMs }) {
		this.seed = seed;
		this.docId = docId;
		this.documentName = documentNameOf(docId);
		this.maxSettleMs = maxSettleMs;
		this.random = createRandom(seed);
		this.clock = new Clock();
		this.actors = [];
		this.errors = [];
		this.nextClientId = 1;
		this.clock.install();
		try {
			this.start({ docId, latencyMs, gaiaLatencyMs, timings });
		} catch (error) {
			this.clock.uninstall();
			this.gaia?.uninstall();
			throw error;
		}
	}

	/**
	 * Builds the fake Gaia, the server and the network on the installed clock.
	 *
	 * @method start
	 * @private
	 */
	start({ docId, latencyMs, gaiaLatencyMs, timings }) {
		this.gaia = new SimGaia({
			clock: this.clock,
			random: this.random,
			latencyMs: gaiaLatencyMs,
			notify: (id, reason) => this.notifyAccess(id, reason)
		});
		this.gaia.install();
		this.gaia.addDoc(docId);
		this.server = createCollabServer({
			gaiaUrl: GAIA_URL,
			secret: SECRET,
			timings,
			logger: { error: (message) => this.errors.push(message), info() {} }
		});
		this.network = new Network({
			clock: this.clock,
			random: this.random,
			latencyMs,
			accept: (socket) => this.server.handleConnection(socket, { url: '/', headers: {} })
		});
	}

	/**
	 * Adds a person: a Gaia user (token = name) who may write or only read.
	 *
	 * @method person
	 * @param {String} name
	 * @param {Object} [options] `{canWrite}` (default true)
	 * @returns {Person}
	 * @public
	 */
	person(name, { canWrite = true } = {}) {
		this.gaia.addUser(name, { canWrite });
		return this.addActor(new Person(this, name, { canWrite, clientId: this.nextClientId++ }));
	}

	/**
	 * Adds an actor of any kind. An actor has `name`, `ydoc`, `isLive()`
	 * (connected and in sync, so it takes part in convergence) and `stop()`.
	 * This is the seam for actor kinds other than people (agents).
	 *
	 * @method addActor
	 * @param {Object} actor
	 * @returns {Object} The actor
	 * @public
	 */
	addActor(actor) {
		this.actors.push(actor);
		return actor;
	}

	/** Moves the clock forward by `ms`, firing every timer on the way. */
	advance(ms) {
		return this.clock.advance(ms);
	}

	/**
	 * Runs the clock until no frame, Gaia answer or timeout is pending
	 * (intervals such as pings run forever, so they do not count).
	 *
	 * @method settle
	 * @param {Object} [options] `{maxMs}`: simulated time allowed (default `maxSettleMs`)
	 * @returns {Promise<Number>} Simulated ms it took
	 * @throws {Error} With the seed, when timeouts are still pending after `maxMs`
	 * @public
	 */
	async settle({ maxMs = this.maxSettleMs } = {}) {
		const started = this.clock.now();
		await this.until(() => this.clock.nextTimeout() === undefined, 'the simulation to settle', maxMs);
		return this.clock.now() - started;
	}

	/**
	 * Runs the clock, timer by timer, until `check()` is true.
	 *
	 * @method until
	 * @param {Function} check
	 * @param {String} what For the error message
	 * @param {Number} [maxMs]
	 * @public
	 */
	async until(check, what, maxMs = this.maxSettleMs) {
		const deadline = this.clock.now() + maxMs;
		const startedReal = performance.now();
		await this.clock.drain();
		while (!check()) {
			if (performance.now() - startedReal > MAX_REAL_MS) {
				throw this.failure(`stuck waiting for ${what}: ${MAX_REAL_MS} real ms passed`);
			}
			const next = this.clock.nextTimer();
			if (next === undefined || next > deadline) {
				const pending = this.clock.pendingTimeouts()
					.map(({ due, source }) => `  due at +${due - this.clock.now()} ms${source ? `\n${source}` : ''}`)
					.join('\n');
				throw this.failure(`timed out waiting for ${what} after ${maxMs} simulated ms; pending timeouts:\n${pending || '  none'}`);
			}
			await this.clock.advance(next - this.clock.now());
		}
	}

	/**
	 * Settles, then checks that every live actor holds the same doc as the
	 * server.
	 *
	 * @method expectConverged
	 * @returns {Promise<String>} The converged content
	 * @throws {Error} With the seed and each side's content, when they differ
	 * @public
	 */
	async expectConverged() {
		await this.settle();
		const live = this.actors.filter((actor) => actor.isLive());
		const document = this.server.documents.get(this.documentName);
		const sides = live.map((actor) => [actor.name, actor.ydoc]);
		if (document) {
			sides.push(['server', document]);
		}
		const xml = sides.map(([name, ydoc]) => [name, ydoc.getXmlFragment('default').toString()]);
		if (new Set(xml.map(([, value]) => value)).size > 1) {
			const detail = xml.map(([name, value]) => `  ${name}: ${value}`).join('\n');
			throw this.failure(`not converged:\n${detail}`);
		}
		return live.length ? live[0].content() : null;
	}

	/**
	 * Gaia's internal access call (D-023) to the collab server, in process.
	 *
	 * @method notifyAccess
	 * @param {String} docId
	 * @param {String} reason locked, unlocked, deleted or access
	 * @returns {Promise<Number>} HTTP status of the answer
	 * @public
	 */
	async notifyAccess(docId, reason) {
		const request = Readable.from([Buffer.from(JSON.stringify({ reason }))]);
		Object.assign(request, {
			method: 'POST',
			url: `/internal/docs/${docId}/access`,
			headers: { 'content-type': 'application/json', 'x-collab-secret': SECRET }
		});
		const response = {
			statusCode: 404,
			headersSent: false,
			writeHead(status) {
				this.statusCode = status;
				this.headersSent = true;
			},
			end() {}
		};
		await this.server.hooks('onRequest', { request, response, instance: this.server }).catch((error) => {
			// The route answered: the hook rejects without an error to stop Hocuspocus' default answer.
			if (error) {
				throw error;
			}
		});
		return response.statusCode;
	}

	/** An error that names the seed, so the run can be replayed. */
	failure(message) {
		return new Error(`${message}\n(sim seed ${this.seed}: replay with SIM_SEED=${this.seed})`);
	}

	/** Ends the run: people leave, the clock and fetch are real again. */
	async close() {
		try {
			for (const actor of this.actors) {
				try {
					actor.stop();
				} catch {
					// one actor failing to stop must not leave the globals faked
				}
			}
			await this.settle().catch(() => {});
		} finally {
			this.clock.uninstall();
			this.gaia.uninstall();
		}
	}
}

/**
 * This function starts a simulation for a test. Its clock is fake until the
 * test ends.
 *
 * @method createSim
 * @param {Object} t The `node:test` test context
 * @param {Object} [options]
 * @param {Number} [options.seed] Seed of the run (default: SIM_SEED, else random; printed as a diagnostic)
 * @param {String} [options.docId] The doc everyone opens (default `doc-1`)
 * @param {Number[]} [options.latencyMs] `[min, max]` network delay of one frame (default [5, 80])
 * @param {Number[]} [options.gaiaLatencyMs] `[min, max]` delay of one Gaia answer (default [5, 40])
 * @param {Object} [options.timings] Server timings; the production defaults when omitted
 * @param {Number} [options.maxSettleMs] Simulated time `settle()` may take (default 10 minutes)
 * @returns {Sim}
 * @public
 */
function createSim(t, options = {}) {
	const seed = options.seed ?? (process.env.SIM_SEED ? Number(process.env.SIM_SEED) : randomSeed());
	t.diagnostic(`sim seed ${seed}`);
	const sim = new Sim(t, {
		seed,
		docId: options.docId ?? 'doc-1',
		latencyMs: options.latencyMs ?? [5, 80],
		gaiaLatencyMs: options.gaiaLatencyMs ?? [5, 40],
		timings: options.timings ?? {},
		maxSettleMs: options.maxSettleMs ?? 10 * 60 * 1000
	});
	t.after(() => sim.close());
	return sim;
}

module.exports = { createSim, Sim };
