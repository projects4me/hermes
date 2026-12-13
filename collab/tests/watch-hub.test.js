const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const { buildDocView } = require('../src/intents/doc-view');
const { WatchHub } = require('../src/intents/watch-hub');
const { WatchSession } = require('../src/intents/watch-session');

const silent = { info: () => {}, error: () => {} };

/** A socket stand-in that records the frames sent. */
function fakeSocket() {
	const handlers = {};
	return {
		OPEN: 1, CONNECTING: 0, readyState: 1, sent: [],
		on: (event, handler) => { handlers[event] = handler; },
		send(frame) { this.sent.push(JSON.parse(frame)); },
		close() { this.readyState = 3; handlers.close?.(); }
	};
}

function watchOn(socket = fakeSocket(), id = 'w_1') {
	const watch = new WatchSession({ socket, id, token: 'ares-token', maxFrameBytes: 1000, messagesPerSecond: 20, onEnd: () => {}, logger: silent });
	watch.start(2000);
	return watch;
}

/** A hub over one loaded doc whose Gaia reads the test answers by hand. */
function hubWith({ refreshMs } = {}) {
	const document = new Y.Doc();
	const reads = [];
	const hub = new WatchHub({
		readDoc: (token, docId) => new Promise((resolve) => reads.push({ docId, resolve })),
		findDocument: (name) => (name === 'doc:doc-1' ? document : undefined),
		loadedNames: () => ['doc:doc-1'],
		view: buildDocView,
		intervalMs: 2000,
		refreshMs,
		logger: silent
	});
	return { hub, reads, document };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a read that finishes after a later one started is dropped', async () => {
	const { hub, reads } = hubWith();
	const watch = watchOn();
	const added = hub.add(watch);
	const rechecked = hub.recheck('doc:doc-1', 'access');
	assert.equal(reads.length, 2);
	reads[1].resolve({ projectId: 'p1', aiMode: 'mine' });
	await rechecked;
	reads[0].resolve({ projectId: 'p1', aiMode: 'asked' });
	await added;
	assert.equal(watch.wantsActivity('doc-1'), true);
	assert.equal(hub.monitors.size, 1);
	hub.closeAll();
});

test('one watch failing to send does not keep the others from the activity', async () => {
	const { hub, reads } = hubWith();
	const broken = watchOn(fakeSocket(), 'w_broken');
	broken.socket.send = () => { throw new Error('half closed'); };
	const working = watchOn(fakeSocket(), 'w_ok');
	const added = Promise.all([hub.add(broken), hub.add(working)]);
	reads.forEach((read) => read.resolve({ projectId: 'p1', aiMode: 'everywhere' }));
	await added;
	hub.notify({ docId: 'doc-1', by: ['user-a'], at: '2026-12-08T10:00:00.000Z' });
	assert.deepEqual(working.socket.sent.at(-1), {
		type: 'activity', docId: 'doc-1', projectId: 'p1', aiMode: 'everywhere', by: ['user-a'], at: '2026-12-08T10:00:00.000Z'
	});
	hub.closeAll();
});

test('the loaded docs are read again every refreshMs while a watch is open', async () => {
	const { hub, reads } = hubWith({ refreshMs: 30 });
	const watch = watchOn();
	hub.add(watch);
	reads[0].resolve({ projectId: 'p1', aiMode: 'mine' });
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.ok(reads.length >= 2);
	reads.slice(1).forEach((read) => read.resolve(null));
	await settle();
	assert.equal(watch.wantsActivity('doc-1'), false);
	assert.equal(hub.monitors.size, 0);
	hub.remove(watch);
	const count = reads.length;
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(reads.length, count);
});
