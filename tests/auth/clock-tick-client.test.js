const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createClockTickClient } = require('../../src/auth/clock-tick-client');

const TICK = { subscriber: 'gaia', sequence: 7, at: '2026-12-14T18:00:00.000Z', intervalSeconds: 1 };

async function startSubscriber(answer) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', (chunk) => {
			raw += chunk;
		});
		req.on('end', () => {
			requests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw) });
			answer(res);
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		requests,
		url: `http://127.0.0.1:${server.address().port}/api/v1/clocktick`,
		close: () => new Promise((r) => {
			server.closeAllConnections();
			server.close(r);
		})
	};
}

function created(res) {
	res.writeHead(201, { 'Content-Type': 'application/json' });
	res.end(JSON.stringify({ data: { type: 'clocktick', id: 'gaia', attributes: {} } }));
}

test('postTick posts the tick as a JSON:API create with the service token', async () => {
	const gaia = await startSubscriber(created);
	try {
		await createClockTickClient().postTick({ url: gaia.url, timeoutMs: 500 }, TICK, 'tok');
		const [request] = gaia.requests;
		assert.equal(request.method, 'POST');
		assert.equal(request.url, '/api/v1/clocktick');
		assert.equal(request.headers.authorization, 'Bearer tok');
		assert.deepEqual(request.body, { data: { type: 'clocktick', attributes: TICK } });
	} finally {
		await gaia.close();
	}
});

test('postTick rejects an error answer with the status only', async () => {
	const gaia = await startSubscriber((res) => {
		res.writeHead(500, { 'Content-Type': 'application/json' });
		res.end('{}');
	});
	try {
		await assert.rejects(
			createClockTickClient().postTick({ url: gaia.url, timeoutMs: 500 }, TICK, 'tok'),
			(error) => error.status === 500 && !error.message.includes('tok')
		);
	} finally {
		await gaia.close();
	}
});

test('postTick gives up after the subscriber timeout', async () => {
	const gaia = await startSubscriber(() => {});
	try {
		const startedAt = Date.now();
		await assert.rejects(
			createClockTickClient().postTick({ url: gaia.url, timeoutMs: 50 }, TICK, 'tok'),
			(error) => error.status === undefined && /ETIMEDOUT/.test(error.message)
		);
		assert.ok(Date.now() - startedAt < 2000);
	} finally {
		await gaia.close();
	}
});

test('postTick counts a 2xx without a body as delivered', async () => {
	const gaia = await startSubscriber((res) => {
		res.writeHead(204);
		res.end();
	});
	try {
		await createClockTickClient().postTick({ url: gaia.url, timeoutMs: 500 }, TICK, 'tok');
		assert.equal(gaia.requests.length, 1);
	} finally {
		await gaia.close();
	}
});

test('postTick gives up at the subscriber timeout even while the answer keeps trickling in', async () => {
	const drips = [];
	const gaia = await startSubscriber((res) => {
		res.writeHead(201, { 'Content-Type': 'application/json' });
		drips.push(setInterval(() => res.write(' '), 20));
	});
	try {
		const startedAt = Date.now();
		await assert.rejects(
			createClockTickClient().postTick({ url: gaia.url, timeoutMs: 100 }, TICK, 'tok'),
			(error) => error.status === undefined && /ETIMEDOUT/.test(error.message)
		);
		assert.ok(Date.now() - startedAt < 2000);
	} finally {
		drips.forEach(clearInterval);
		await gaia.close();
	}
});
