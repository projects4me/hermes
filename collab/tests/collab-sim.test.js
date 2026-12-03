/**
 * Simulations of people editing one doc through the collab server, on a
 * fake clock over a jittery in-process network (tests/support/sim). A
 * failing run names its seed; replay it with SIM_SEED=<seed>.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSim } = require('./support/sim');
const { DEFAULT_TIMINGS } = require('../src/collab-server');

const OPTIONS = { timeout: 20000 };

/** Fixed seeds, so every run of the suite covers the same 20 interleavings; SIM_SEED runs one. */
const SEEDS = process.env.SIM_SEED
	? [Number(process.env.SIM_SEED)]
	: [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987, 1597, 2584, 4181, 6765, 10946];

const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'lorem', 'ipsum', 'doc', 'yjs', ' ', '\n'];

/** One random edit of one person: type a word somewhere, or delete a short range. */
function randomEdit(sim, person) {
	const { random } = sim;
	const length = person.content().length;
	if (random.chance(0.7)) {
		person.type(random.pick(WORDS), { at: random.int(0, length) });
	} else {
		const from = random.int(0, length);
		person.delete(from, from + random.int(1, 6));
	}
}

/**
 * One random step of one person: an edit, or dropping off the network to
 * come back later (`offlineUntil` holds who is offline until when).
 */
function randomStep(sim, person, offlineUntil) {
	if (offlineUntil.has(person) && sim.clock.now() >= offlineUntil.get(person)) {
		offlineUntil.delete(person);
		person.online();
	} else if (offlineUntil.has(person) || sim.random.chance(0.85)) {
		randomEdit(sim, person);
	} else {
		// Up to 75 s offline: long enough for the server to time out a held connection (two missed pings).
		offlineUntil.set(person, sim.clock.now() + sim.random.int(500, 75000));
		person.offline({ drop: sim.random.chance(0.5) });
	}
}

async function connectWriters(sim, names) {
	const people = names.map((name) => sim.person(name));
	for (const person of people) {
		await person.connect();
	}
	return people;
}

for (const seed of SEEDS) {
	test(`three people typing and deleting with offline periods converge, and Gaia gets the content (seed ${seed})`, OPTIONS, async (t) => {
		const sim = createSim(t, { seed });
		const people = await connectWriters(sim, ['ana', 'bo', 'cy']);
		const offlineUntil = new Map();

		for (let step = 0; step < 150; step += 1) {
			randomStep(sim, sim.random.pick(people), offlineUntil);
			await sim.advance(sim.random.int(0, 800));
		}
		for (const person of offlineUntil.keys()) {
			person.online();
		}

		const content = await sim.expectConverged();
		assert.ok(people.every((person) => person.isLive()), sim.failure('everyone is back in sync').message);
		assert.equal(sim.gaia.savedContent(sim.docId), content, sim.failure('Gaia has the converged content').message);
		assert.notEqual(sim.gaia.saved(sim.docId).html, null, sim.failure('the idle render wrote html').message);
		// A held link that comes back delivers its backlog in a burst, which the rate limit may close
		// (4429); the provider reconnects and resyncs. Nothing else may go wrong.
		const unexpected = sim.errors.filter((message) => !message.endsWith('connection closed (too many updates)'));
		assert.deepEqual(unexpected, [], sim.failure('the server logged no other error').message);
	});
}

test('the content is rendered for Gaia only once the doc has been idle for the render time', OPTIONS, async (t) => {
	const sim = createSim(t, { seed: 42 });
	const [ana, bo] = await connectWriters(sim, ['ana', 'bo']);

	ana.type('first words');
	await sim.advance(1000);
	bo.type(' and more', { at: 11 });
	await sim.advance(DEFAULT_TIMINGS.debounceMs + 1000);
	// The debounced save has the Yjs state, but nothing is rendered yet.
	assert.equal(sim.gaia.savedContent(sim.docId), 'first words and more');
	assert.equal(sim.gaia.saved(sim.docId).html, null);

	await sim.advance(DEFAULT_TIMINGS.renderIdleMs - DEFAULT_TIMINGS.debounceMs - 2000);
	assert.equal(sim.gaia.saved(sim.docId).html, null, 'not rendered before the idle time');

	await sim.advance(2000);
	await sim.settle();
	assert.match(sim.gaia.saved(sim.docId).html, /first words and more/);
	assert.equal(sim.gaia.saved(sim.docId).plainText.trim(), 'first words and more');
});

test('a lock mid-session makes everyone read-only with the access message, and edits stop there', OPTIONS, async (t) => {
	const sim = createSim(t, { seed: 7 });
	const people = await connectWriters(sim, ['ana', 'bo', 'cy']);
	for (let step = 0; step < 20; step += 1) {
		randomEdit(sim, sim.random.pick(people));
		await sim.advance(sim.random.int(0, 300));
	}

	// Saved first: once locked no writer is left to save edits still in the debounce window.
	const content = await sim.expectConverged();
	assert.equal(await sim.gaia.lock(sim.docId), 202);
	assert.equal(await sim.expectConverged(), content);
	for (const person of people) {
		assert.deepEqual(person.messages().filter((message) => message.type === 'access'), [
			{ type: 'access', readOnly: true, reason: 'locked' }
		], person.name);
		assert.equal(person.type('blocked'), false, `${person.name}'s editor refuses edits`);
	}

	// An edit sent anyway is ignored by the server: no one else gets it and Gaia keeps the content.
	const [ana, bo, cy] = people;
	assert.equal(ana.type(' forced', { force: true }), true);
	await sim.settle();
	assert.equal(bo.content(), content);
	assert.equal(cy.content(), content);
	assert.equal(sim.gaia.savedContent(sim.docId), content);
});

test('a delete mid-session closes everyone with 4401 and they stay closed', OPTIONS, async (t) => {
	const sim = createSim(t, { seed: 11 });
	const people = await connectWriters(sim, ['ana', 'bo', 'cy']);
	for (let step = 0; step < 20; step += 1) {
		randomEdit(sim, sim.random.pick(people));
		await sim.advance(sim.random.int(0, 300));
	}

	assert.equal(await sim.gaia.delete(sim.docId), 202);
	await sim.settle();
	await sim.advance(60000);
	for (const person of people) {
		assert.deepEqual(person.messages().filter((message) => message.type === 'deleted'), [{ type: 'deleted' }], person.name);
		assert.deepEqual(person.closes(), [{ code: 4401, reason: 'doc deleted' }], person.name);
		assert.equal(person.isLive(), false, person.name);
	}
});

test('a reader sees the writers converge but cannot edit', OPTIONS, async (t) => {
	const sim = createSim(t, { seed: 99 });
	const [ana] = await connectWriters(sim, ['ana']);
	const reader = await sim.person('rex', { canWrite: false }).connect();

	ana.type('only ana writes');
	assert.equal(reader.type('rex too'), false);
	assert.equal(await sim.expectConverged(), 'only ana writes');
	assert.equal(reader.content(), 'only ana writes');
});
