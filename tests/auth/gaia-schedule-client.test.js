const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createGaiaScheduleClient } = require('../../src/auth/gaia-schedule-client');

async function startGaia(status) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', (chunk) => {
			raw += chunk;
		});
		req.on('end', () => {
			requests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw) });
			res.writeHead(status, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ data: { type: 'scheduletick', id: 't-1', attributes: {} } }));
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('postTick posts name and slot with the service token', async () => {
	const gaia = await startGaia(201);
	try {
		await createGaiaScheduleClient({ gaiaUrl: gaia.url }).postTick({ name: 'docs.reconcile', slot: '2026-12-03T10:00:00Z' }, 'tok');
		const [request] = gaia.requests;
		assert.equal(request.method, 'POST');
		assert.equal(request.url, '/api/v1/scheduletick');
		assert.equal(request.headers.authorization, 'Bearer tok');
		assert.deepEqual(request.body, {
			data: { type: 'scheduletick', attributes: { name: 'docs.reconcile', slot: '2026-12-03T10:00:00Z' } }
		});
	} finally {
		await gaia.close();
	}
});

test('postTick rejects a duplicate with the status only', async () => {
	const gaia = await startGaia(409);
	try {
		await assert.rejects(
			createGaiaScheduleClient({ gaiaUrl: gaia.url }).postTick({ name: 'docs.reconcile', slot: '2026-12-03T10:00:00Z' }, 'tok'),
			(error) => error.status === 409 && !error.message.includes('tok')
		);
	} finally {
		await gaia.close();
	}
});
