const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDocView } = require('../src/intents/doc-view');
const { ActivityMonitor } = require('../src/intents/activity-monitor');
const { element, ydocWith } = require('./support/ydoc-builder');

/** A clock the test moves by hand: timers run only on `advance`. */
function fakeTimers() {
	let now = Date.parse('2026-12-08T10:00:00Z');
	let timers = [];
	return {
		now: () => now,
		setTimeout(fn, wait) {
			const timer = { fn, at: now + wait };
			timers.push(timer);
			return timer;
		},
		clearTimeout(timer) {
			timers = timers.filter((other) => other !== timer);
		},
		advance(ms) {
			now += ms;
			const due = timers.filter((timer) => timer.at <= now);
			timers = timers.filter((timer) => timer.at > now);
			due.forEach((timer) => timer.fn());
		}
	};
}

const person = (userId) => ({ context: { userId } });

function monitored() {
	const document = ydocWith(element('paragraph', { blockId: 'b1' }, ['Contacts are']));
	const timers = fakeTimers();
	const pings = [];
	const monitor = new ActivityMonitor({
		document, docId: 'doc-1', view: buildDocView, intervalMs: 2000, onActivity: (ping) => pings.push(ping), timers
	});
	monitor.start();
	const typeText = (origin, content, marks = {}) => document.transact(() => {
		const paragraph = document.getXmlFragment('default').get(0);
		paragraph.get(0).insert(0, content, marks);
	}, origin);
	return { document, timers, pings, monitor, typeText };
}

test('a person edit that changes the accepted view is reported with who made it', () => {
	const { timers, pings, typeText } = monitored();
	typeText(person('user-a'), 'All ');
	timers.advance(0);
	assert.deepEqual(pings, [{ docId: 'doc-1', by: ['user-a'], at: '2026-12-08T10:00:00.000Z' }]);
});

test('edits within the interval are coalesced into one report with every person', () => {
	const { timers, pings, typeText } = monitored();
	typeText(person('user-a'), 'A');
	timers.advance(0);
	typeText(person('user-a'), 'B');
	typeText(person('user-b'), 'C');
	timers.advance(1999);
	assert.equal(pings.length, 1);
	timers.advance(1);
	assert.equal(pings.length, 2);
	assert.deepEqual(pings[1].by, ['user-a', 'user-b']);
});

test('an agent write, a restore, or a person suggestion that leaves the accepted view is not reported', () => {
	const { timers, pings, typeText } = monitored();
	typeText('agent:session-1', 'Agent text ');
	timers.advance(2000);
	typeText(person('user-a'), 'proposed ', { suggestionInsert: { id: 's_1' } });
	timers.advance(2000);
	assert.deepEqual(pings, []);
});

test('an agent change moves the baseline, so a later person edit is compared with it', () => {
	const { timers, pings, typeText } = monitored();
	typeText('agent:session-1', 'Agent ');
	timers.advance(0);
	typeText(person('user-a'), 'Mine ');
	timers.advance(2000);
	assert.equal(pings.length, 1);
	assert.deepEqual(pings[0].by, ['user-a']);
});

test('a stopped monitor reports nothing', () => {
	const { timers, pings, typeText, monitor } = monitored();
	typeText(person('user-a'), 'A');
	monitor.stop();
	timers.advance(2000);
	typeText(person('user-a'), 'B');
	timers.advance(2000);
	assert.deepEqual(pings, []);
});
