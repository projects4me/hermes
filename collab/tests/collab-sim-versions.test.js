/**
 * Simulations of versions, restore and lock on the collab server, on
 * the harness in tests/support/sim: simulated time, a jittery network, the
 * stub Gaia. A failing run names its seed; replay it with SIM_SEED=<seed>.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSim } = require('./support/sim');
const { DEFAULT_TIMINGS } = require('../src/collab-server');

const OPTIONS = { timeout: 20000 };
const IDLE = DEFAULT_TIMINGS.versionIdleMs;

/** Fixed seeds, so every run covers the same interleavings; SIM_SEED runs one. */
const SEEDS = process.env.SIM_SEED ? [Number(process.env.SIM_SEED)] : [1, 2, 3, 5, 8, 13, 21, 34];

async function connectAll(sim, names) {
	const people = names.map((name) => sim.person(name));
	for (const person of people) {
		await person.connect();
	}
	return people;
}

/** One burst of typing: `count` short edits a few hundred ms apart. */
async function burst(sim, person, count) {
	for (let index = 0; index < count; index += 1) {
		person.type(` w${sim.random.int(0, 99)}`);
		await sim.advance(sim.random.int(100, 900));
	}
}

const kinds = (sim) => sim.gaia.versions(sim.docId).map((version) => version.kind);

/** Sends a stateless request and runs the clock until the answer of that type arrives. */
async function ask(sim, person, message, answerType) {
	const seen = person.messages().filter((received) => received.type === answerType).length;
	person.send(message);
	await sim.until(() => person.messages().filter((received) => received.type === answerType).length > seen, `${person.name}'s ${answerType}`);
	return person.messages().filter((received) => received.type === answerType).pop();
}

for (const seed of SEEDS) {
	test(`auto versions follow idle periods with changes, and a last leaver with changes (seed ${seed})`, OPTIONS, async (t) => {
		const sim = createSim(t, { seed });
		const [ana, bo] = await connectAll(sim, ['ana', 'bo']);

		// Nothing changed yet: an idle period makes no version.
		await sim.advance(IDLE + 60000);
		assert.deepEqual(kinds(sim), [], sim.failure('no version without changes').message);

		// Bursts less than the idle time apart are one burst: one version after the quiet time.
		await burst(sim, ana, 6);
		await burst(sim, bo, 6);
		assert.deepEqual(kinds(sim), [], sim.failure('no version while people still type').message);
		await sim.advance(IDLE + 60000);
		await sim.settle();
		assert.deepEqual(kinds(sim), ['auto'], sim.failure('one auto version after the idle time').message);
		assert.equal(sim.gaia.versions(sim.docId)[0].content, ana.content(), sim.failure('it holds the doc').message);

		// A second idle period without changes makes none.
		await sim.advance(2 * IDLE);
		assert.deepEqual(kinds(sim), ['auto'], sim.failure('no version for an idle period without changes').message);

		// A second burst, then both leave before the idle time: the last leaver's version.
		await burst(sim, bo, 4);
		ana.disconnect();
		await sim.advance(1000);
		assert.deepEqual(kinds(sim), ['auto'], sim.failure('one is still there, so no version yet').message);
		const final = bo.content();
		bo.disconnect();
		await sim.settle();
		assert.deepEqual(kinds(sim), ['auto', 'auto'], sim.failure('a version when the last person leaves').message);
		assert.equal(sim.gaia.versions(sim.docId)[1].content, final, sim.failure('it holds the final content').message);
		assert.deepEqual(sim.errors, [], sim.failure('no server error').message);
	});

	test(`the last person leaving without changes makes no version (seed ${seed})`, OPTIONS, async (t) => {
		const sim = createSim(t, { seed });
		const [ana, bo] = await connectAll(sim, ['ana', 'bo']);
		ana.disconnect();
		bo.disconnect();
		await sim.settle();
		await sim.advance(IDLE + 1000);
		assert.deepEqual(kinds(sim), [], sim.failure('no version').message);
	});

	test(`a named version mid-session is saved with its name while people keep typing (seed ${seed})`, OPTIONS, async (t) => {
		const sim = createSim(t, { seed });
		const [ana, bo] = await connectAll(sim, ['ana', 'bo']);
		await burst(sim, ana, 5);
		bo.type(' bo', { at: 0 });

		const answer = ask(sim, bo, { type: 'version.name', name: 'First draft' }, 'version.named');
		await burst(sim, ana, 3);
		const named = await answer;
		await sim.settle();

		const versions = sim.gaia.versions(sim.docId);
		const draft = versions.find((version) => version.kind === 'named');
		assert.equal(draft?.name, 'First draft', sim.failure('the named version is in Gaia').message);
		assert.equal(String(named.versionId), String(draft.id), sim.failure('the requester got its id').message);
		await sim.expectConverged();
	});

	test(`a Gaia outage delays versions and content saves; editing never stops (seed ${seed})`, OPTIONS, async (t) => {
		const sim = createSim(t, { seed });
		const [ana, bo] = await connectAll(sim, ['ana', 'bo']);
		ana.type('before');
		await sim.expectConverged();
		const writesBefore = sim.gaia.writes().length;
		// Settling ran the idle time out, so the first text has its version already.
		const versionsBefore = kinds(sim);

		sim.gaia.outage(503);
		for (let round = 0; round < 6; round += 1) {
			ana.type(` a${round}`);
			bo.type(` b${round}`, { at: 0 });
			await sim.advance(IDLE / 4);
			assert.equal(ana.content(), bo.content(), sim.failure('editing goes on and people agree during the outage').message);
		}
		assert.deepEqual(kinds(sim), versionsBefore, sim.failure('no version during the outage').message);
		const outageContent = ana.content();
		assert.notEqual(sim.gaia.savedContent(sim.docId), outageContent, sim.failure('the content is not saved during the outage').message);

		sim.gaia.outage(null);
		const content = await sim.expectConverged();
		assert.equal(content, outageContent);
		assert.equal(sim.gaia.savedContent(sim.docId), content, sim.failure('the content arrives after the outage').message);
		assert.ok(sim.gaia.writes().length > writesBefore);
		assert.deepEqual(kinds(sim), [...versionsBefore, 'auto'], sim.failure('the version arrives after the outage').message);
		assert.equal(sim.gaia.versions(sim.docId).pop().content, content);
		assert.ok(ana.isLive() && bo.isLive(), sim.failure('nobody was disconnected').message);
	});

	test(`people keep typing while a third restores an older version, and everyone converges (seed ${seed})`, OPTIONS, async (t) => {
		const sim = createSim(t, { seed });
		const [ana, bo, cy, dan] = await connectAll(sim, ['ana', 'bo', 'cy', 'dan']);
		const old = 'alpha\nbeta\ngamma';
		ana.type(old);
		await sim.advance(IDLE + 60000);
		await sim.settle();
		const [first] = sim.gaia.versions(sim.docId);
		assert.equal(first?.content, old, sim.failure('the older version holds the first text').message);

		// The doc moves on: an extra paragraph and more text in the second one.
		bo.type('\nextra', { at: old.indexOf('\ngamma') });
		cy.type(' plus', { at: 'alpha\nbeta'.length });
		// Not settled: the idle time must not run out, or the doc is versioned before the restore.
		await sim.advance(2000);
		const before = ana.content();
		assert.notEqual(before, old);

		// Dan goes offline holding an edit in a paragraph the restore keeps.
		dan.offline();
		dan.type(' D!', { at: 'alpha'.length });

		const restored = ask(sim, cy, { type: 'restore', ref: 'r1', versionId: first.id }, 'restore.result');
		// While the server works on it, ana and bo keep typing in the paragraph that goes away.
		const extraAt = ana.content().indexOf('\nextra');
		assert.ok(extraAt >= 0, sim.failure('ana has the extra paragraph before the restore').message);
		for (let step = 0; step < 5; step += 1) {
			ana.type(` x${step}`, { at: extraAt + '\nextra'.length });
			await sim.advance(sim.random.int(1, 6));
		}
		// The moment the server has applied it, before anyone has the update, they type in surviving paragraphs.
		await sim.until(() => sim.server.documents.get(sim.documentName).getXmlFragment('default').toString().includes('extra') === false, 'the server to apply the restore');
		ana.type(' A!', { at: 'alpha'.length });
		const lastParagraphStart = bo.content().lastIndexOf('\n') + 1;
		bo.type('B! ', { at: lastParagraphStart });
		const result = await restored;
		assert.equal(result.ok, true, sim.failure('the restore succeeded').message);
		await sim.advance(30000);
		dan.online();

		const content = await sim.expectConverged();
		assert.ok(!content.includes('extra'), sim.failure(`the extra paragraph is gone: ${content}`).message);
		for (const kept of [' A!', ' D!', 'B! ']) {
			assert.ok(content.includes(kept.trim()), sim.failure(`${kept.trim()} typed in a surviving paragraph is kept: ${content}`).message);
		}
		assert.ok(content.includes('beta') && !content.includes('plus'), sim.failure(`beta is restored: ${content}`).message);
		for (const person of [ana, bo, cy, dan]) {
			assert.ok(person.isLive(), sim.failure(`${person.name} is connected`).message);
			assert.deepEqual(person.closes(), [], sim.failure(`${person.name} was not disconnected`).message);
			assert.ok(
				person.messages().some((message) => message.type === 'restored' && message.versionId === String(first.id)),
				sim.failure(`${person.name} got restored`).message
			);
		}

		const versions = sim.gaia.versions(sim.docId);
		const at = versions.findIndex((version) => version.kind === 'restore');
		assert.equal(at, 2, sim.failure(`the restore version follows the first and the pre-restore version: ${JSON.stringify(versions)}`).message);
		const restoreVersion = versions[at];
		const preRestore = versions[at - 1];
		assert.equal(preRestore.kind, 'auto', sim.failure('the pre-restore auto version comes right before it').message);
		assert.ok(preRestore.content.includes('extra'), sim.failure('the pre-restore version holds the doc before the restore').message);
		assert.ok(!restoreVersion.content.includes('extra'));
		assert.equal(restoreVersion.restoredFromId, first.id);
		assert.equal(String(result.versionId), String(restoreVersion.id), sim.failure('the requester got the restore version').message);
		assert.equal(sim.gaia.savedContent(sim.docId), content, sim.failure('Gaia has the converged content').message);
		assert.deepEqual(sim.errors, [], sim.failure('no server error').message);
	});

	test(`a person offline with dropped frames during a restore reconnects and converges (seed ${seed})`, OPTIONS, async (t) => {
		const sim = createSim(t, { seed });
		const [ana, bo] = await connectAll(sim, ['ana', 'bo']);
		ana.type('one\ntwo');
		await sim.advance(IDLE + 60000);
		await sim.settle();
		const [first] = sim.gaia.versions(sim.docId);
		ana.type('\nthree');
		await sim.settle();

		bo.offline({ drop: true });
		const result = await ask(sim, ana, { type: 'restore', ref: 'r2', versionId: first.id }, 'restore.result');
		assert.equal(result.ok, true);
		await sim.advance(5000);
		assert.equal(bo.content(), 'one\ntwo\nthree', sim.failure('bo missed the restore while offline').message);
		bo.online();
		const content = await sim.expectConverged();
		assert.equal(content, 'one\ntwo', sim.failure('both hold the restored content').message);
		assert.equal(bo.content(), 'one\ntwo');
		assert.ok(bo.isLive());
	});

	test(`a lock mid-session stops versions and refuses a restore with doc_locked (seed ${seed})`, OPTIONS, async (t) => {
		const sim = createSim(t, { seed });
		const [ana, bo, cy] = await connectAll(sim, ['ana', 'bo', 'cy']);
		ana.type('start');
		const named = await ask(sim, ana, { type: 'version.name', name: 'Start' }, 'version.named');
		await burst(sim, bo, 5);
		const beforeLock = kinds(sim);

		assert.equal(await sim.gaia.lock(sim.docId), 202);
		await burst(sim, cy, 3);
		for (const person of [ana, bo, cy]) {
			assert.deepEqual(person.messages().filter((message) => message.type === 'access'), [
				{ type: 'access', readOnly: true, reason: 'locked' }
			], person.name);
			assert.equal(person.type('nope'), false, `${person.name} is read-only`);
		}

		const result = await ask(sim, bo, { type: 'restore', ref: 'r3', versionId: named.versionId }, 'restore.result');
		assert.deepEqual({ ok: result.ok, code: result.code }, { ok: false, code: 'doc_locked' }, sim.failure('a restore is refused').message);

		await sim.advance(2 * IDLE);
		ana.disconnect();
		bo.disconnect();
		cy.disconnect();
		await sim.settle();
		await sim.advance(IDLE);
		assert.deepEqual(kinds(sim), beforeLock, sim.failure('no version after the lock, not even when the last person leaves').message);
	});
}
