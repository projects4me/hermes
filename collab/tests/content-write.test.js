const test = require('node:test');
const assert = require('node:assert/strict');
const Y = require('yjs');
const WebSocket = require('ws');

globalThis.crypto ??= require('node:crypto').webcrypto;

const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');
const { createCollabServer } = require('../src/collab-server');
const { SCHEMA_VERSION, editorJson, writeSchemaVersion } = require('deltos');
const { element, text, ydocWith } = require('./support/ydoc-builder');
const { startStubGaia, WRITER } = require('./support/stub-gaia');

const SECRET = 'test-secret';
const OPTIONS = { timeout: 10000 };
const FAST = { debounceMs: 50, maxDebounceMs: 200, renderIdleMs: 300, connectionTimeoutMs: 1000, finalSaveRetryMs: [100, 100] };

function silentLogger() {
	const errors = [];
	return { errors, error: (message) => errors.push(message), info() {} };
}

/** Cleanups run last-in first-out: providers leave, then the server stops, then Gaia. */
function cleanups(t) {
	if (!t.cleanups) {
		t.cleanups = [];
		t.after(async () => {
			for (const cleanup of t.cleanups.reverse()) {
				await cleanup();
			}
		});
	}
	return t.cleanups;
}

async function setup(t, options = {}) {
	const gaia = await startStubGaia();
	cleanups(t).push(() => gaia.close());
	gaia.addDoc('doc-1', { projectId: 'project-1' });
	gaia.addDoc('doc-locked', { projectId: 'project-1', locked: true });
	gaia.addUser('writer-a', { id: 'user-a', permissions: WRITER });
	gaia.addUser('api-client', { id: 'user-api', permissions: WRITER });
	gaia.addUser('no-content', { id: 'user-n', permissions: { ...WRITER, 'doccontent.update': 0 } });
	const server = createCollabServer({ gaiaUrl: gaia.url, port: 0, secret: SECRET, timings: FAST, logger: silentLogger(), ...options });
	await server.listen(0);
	cleanups(t).push(() => server.destroy());
	return { gaia, server };
}

function connect(t, server, token) {
	return new Promise((resolve, reject) => {
		const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.address.port}`, WebSocketPolyfill: WebSocket, quiet: true });
		const provider = new HocuspocusProvider({
			websocketProvider: socket,
			name: 'doc:doc-1',
			token,
			document: new Y.Doc(),
			quiet: true,
			onSynced: () => resolve(provider),
			onAuthenticationFailed: ({ reason }) => reject(new Error(`authentication failed: ${reason}`))
		});
		cleanups(t).push(() => {
			provider.destroy();
			socket.destroy();
		});
	});
}

function writeParagraph(provider, text) {
	const fragment = provider.document.getXmlFragment('default');
	const paragraph = new Y.XmlElement('paragraph');
	const xmlText = new Y.XmlText();
	xmlText.insert(0, text);
	paragraph.insert(0, [xmlText]);
	fragment.insert(fragment.length, [paragraph]);
}

async function waitFor(check, timeoutMs = 3000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) {
			throw new Error('timed out');
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

async function put(server, docId, body, { token = 'api-client', raw } = {}) {
	const response = await fetch(`http://127.0.0.1:${server.address.port}/api/docs/${docId}/content`, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json', ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
		body: raw ?? JSON.stringify(body)
	});
	const text = await response.text();
	return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

function contentRow(gaia) {
	return [...gaia.contents.values()][0]?.attributes;
}

function savedBlocks(gaia) {
	const ydoc = new Y.Doc();
	Y.applyUpdate(ydoc, new Uint8Array(Buffer.from(contentRow(gaia).state, 'base64')));
	return editorJson(ydoc).content;
}

function tokensOf(gaia, pathStart) {
	return gaia.requests
		.filter((request) => request.path.startsWith(pathStart) && request.method !== 'GET')
		.map((request) => request.headers.authorization);
}

test('a replace on a doc nobody has open loads it, takes a checkpoint, saves and renders with the caller\'s token', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);

	const answer = await put(server, 'doc-1', { format: 'markdown', content: '# Plan\n\nFirst *step*.', mode: 'replace' });

	assert.equal(answer.status, 200);
	assert.equal(answer.body.saved, true);
	assert.match(answer.body.checkpointVersionId, /^version-/);
	const checkpoint = gaia.versions.get(answer.body.checkpointVersionId).attributes;
	assert.equal(checkpoint.kind, 'checkpoint');
	const row = contentRow(gaia);
	assert.match(row.html, /<h1[^>]*>Plan<\/h1>/);
	assert.match(row.html, /<em>step<\/em>/);
	assert.match(row.plainText, /First step\./);
	const blocks = savedBlocks(gaia);
	assert.deepEqual(blocks.map((block) => block.type), ['heading', 'paragraph']);
	assert.ok(blocks.every((block) => /^[0-9a-z]{12}$/.test(block.attrs.blockId)), 'every block gets an id');
	assert.ok(tokensOf(gaia, '/api/v1/doccontent').every((header) => header === 'Bearer api-client'));
	assert.ok(tokensOf(gaia, '/api/v1/docversion').every((header) => header === 'Bearer api-client'));
	await waitFor(() => server.getDocumentsCount() === 0);
});

test('an append to a loaded doc goes into the live doc, after its content, so open editors see it', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const editor = await connect(t, server, 'writer-a');
	writeParagraph(editor, 'typed by a person');
	await waitFor(() => contentRow(gaia)?.state !== undefined);
	const versionsBefore = gaia.versions.size;

	const answer = await put(server, 'doc-1', { format: 'html', content: '<p>from the API</p>', mode: 'append' });

	assert.equal(answer.status, 200, JSON.stringify(answer.body));
	assert.equal(answer.body.checkpointVersionId, null, 'an append takes no checkpoint');
	assert.equal(gaia.versions.size, versionsBefore);
	await waitFor(() => editorJson(editor.document).content.length === 2);
	const blocks = editorJson(editor.document).content;
	assert.deepEqual(blocks.map((block) => block.content[0].text), ['typed by a person', 'from the API']);
	assert.notEqual(blocks[0].attrs.blockId, blocks[1].attrs.blockId);
	assert.match(contentRow(gaia).html, /from the API/);
	assert.equal(server.getDocumentsCount(), 1, 'the doc stays loaded for its editor');
});

test('a mermaid fence becomes a diagram block and other fences keep their language', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);

	const content = '```mermaid\ngraph TD\n  A-->B\n```\n\n```js\nlet a = 1;\n```\n';
	const answer = await put(server, 'doc-1', { format: 'markdown', content, mode: 'replace' });

	assert.equal(answer.status, 200);
	const [diagram, code] = savedBlocks(gaia);
	assert.equal(diagram.type, 'diagram');
	assert.equal(diagram.attrs.language, 'mermaid');
	assert.equal(diagram.content[0].text, 'graph TD\n  A-->B');
	assert.equal(code.type, 'codeBlock');
	assert.equal(code.attrs.language, 'js');
	assert.equal(code.content[0].text, 'let a = 1;');
});

test('a locked doc is refused with 423 and nothing is written', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);

	const answer = await put(server, 'doc-locked', { format: 'markdown', content: 'x', mode: 'replace' });

	assert.equal(answer.status, 423);
	assert.equal(answer.body.error, 'doc_locked');
	assert.equal(gaia.writes().length, 0);
	assert.equal(gaia.versions.size, 0);
});

test('a doc locked while it is open is refused too', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	await connect(t, server, 'writer-a');
	gaia.lockDoc('doc-1', true);

	const answer = await put(server, 'doc-1', { format: 'markdown', content: 'x', mode: 'append' });

	assert.equal(answer.status, 423);
});

test('access is checked like a person\'s connection: token, doc.get and doccontent.update', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const body = { format: 'markdown', content: 'x', mode: 'append' };

	const missing = await put(server, 'doc-1', body, { token: null });
	assert.equal(missing.status, 401);
	assert.equal((await put(server, 'doc-1', body, { token: 'unknown-token' })).status, 401);
	const denied = await put(server, 'doc-1', body, { token: 'no-content' });
	assert.equal(denied.status, 403);
	assert.equal(denied.body.reason, 'doccontent.update denied');
	assert.equal((await put(server, 'doc-gone', body)).status, 404);
	assert.equal(gaia.writes().length, 0);
});

test('content that does not fit is refused with 422 and the reason, and a bad body with 400', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);

	const suggestion = await put(server, 'doc-1', { format: 'html', content: '<p><ins data-suggestion-id="s_1">x</ins></p>', mode: 'replace' });
	assert.equal(suggestion.status, 422);
	assert.equal(suggestion.body.error, 'invalid_content');
	assert.equal(suggestion.body.reason, 'content must not contain a suggestion mark');

	const proposed = await put(server, 'doc-1', { format: 'html', content: '<section data-proposed-block data-op="insert"><p>x</p></section>', mode: 'replace' });
	assert.equal(proposed.status, 422);
	assert.equal(proposed.body.reason, 'content must not contain a proposed block');

	assert.equal((await put(server, 'doc-1', { format: 'rtf', content: 'x', mode: 'replace' })).status, 400);
	assert.equal((await put(server, 'doc-1', { format: 'html', content: 1, mode: 'replace' })).status, 400);
	assert.equal((await put(server, 'doc-1', { format: 'html', content: 'x' })).status, 400);
	assert.equal((await put(server, 'doc-1', null, { raw: 'not json' })).status, 400);
	assert.equal(gaia.versions.size, 0);
	assert.equal(gaia.writes().length, 0);
});

test('a body over the configured size is refused with 413', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t, { limits: { maxWriteBytes: 100 } });

	const answer = await put(server, 'doc-1', { format: 'markdown', content: 'x'.repeat(200), mode: 'append' });

	assert.equal(answer.status, 413);
	assert.equal(answer.body.error, 'too_large');
	assert.equal(gaia.writes().length, 0);
});

test('only PUT is taken on the content route', OPTIONS, async (t) => {
	const { server } = await setup(t);

	const response = await fetch(`http://127.0.0.1:${server.address.port}/api/docs/doc-1/content`);

	assert.equal(response.status, 405);
	assert.equal(response.headers.get('allow'), 'PUT');
});

test('a replace whose checkpoint Gaia fails, or refuses the caller for, writes nothing', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	gaia.failNextCreates(1, 500);

	const failed = await put(server, 'doc-1', { format: 'markdown', content: 'x', mode: 'replace' });

	assert.equal(failed.status, 502);
	assert.equal(failed.body.error, 'checkpoint_failed');
	assert.equal(gaia.versions.size, 0);
	assert.equal(contentRow(gaia), undefined);

	gaia.refuseWrites('api-client', 403);
	const refused = await put(server, 'doc-1', { format: 'markdown', content: 'x', mode: 'replace' });
	assert.equal(refused.status, 403);
	assert.equal(contentRow(gaia), undefined);
});

test('a save Gaia refuses with the caller\'s token is taken back, never saved with another writer\'s token', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const editor = await connect(t, server, 'writer-a');
	writeParagraph(editor, 'typed by a person');
	await waitFor(() => contentRow(gaia)?.state !== undefined);
	gaia.refuseWrites('api-client', 403);

	const answer = await put(server, 'doc-1', { format: 'html', content: '<p>from the API</p>', mode: 'append' });

	assert.equal(answer.status, 403);
	assert.equal(answer.body.error, 'forbidden');
	// The person keeps typing; their saves never carry the refused write.
	writeParagraph(editor, 'more from a');
	await waitFor(() => savedBlocks(gaia).length === 2);
	const texts = savedBlocks(gaia).map((block) => block.content[0].text);
	assert.deepEqual(texts, ['typed by a person', 'more from a']);
	await waitFor(() => editorJson(editor.document).content.length === 2);
	assert.ok(!JSON.stringify(editorJson(editor.document)).includes('from the API'));
});

test('a replace that would remove an owner-only suggestion made for someone else is undone and refused (409)', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const suggestion = { id: 's1', source: 'agent', authorId: 'agent-1', actedFor: 'user-a', requestId: 'req-1', ownerOnly: true };
	const stored = ydocWith(element('paragraph', { blockId: 'p00000000001' }, ['Keep ', text('new', { suggestionInsert: suggestion })]));
	writeSchemaVersion(stored, SCHEMA_VERSION);
	gaia.addContent({ docId: 'doc-1', projectId: 'project-1', state: Buffer.from(Y.encodeStateAsUpdate(stored)).toString('base64') });

	const answer = await put(server, 'doc-1', { format: 'markdown', content: 'all new', mode: 'replace' });

	assert.equal(answer.status, 409);
	assert.equal(answer.body.error, 'suggestion_refused');
	assert.match(answer.body.reason, /s1/);
	assert.ok(!/all new/.test(contentRow(gaia).html ?? ''), 'the write was not saved');
});

test('HTML links keep safe URLs only', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);

	const html = '<p><a href="javascript:alert(1)">bad</a> <a href="https://projects4.me">good</a></p>';
	const answer = await put(server, 'doc-1', { format: 'html', content: html, mode: 'replace' });

	assert.equal(answer.status, 200);
	const links = savedBlocks(gaia)[0].content.flatMap((node) => node.marks ?? []).map((mark) => mark.attrs.href);
	assert.deepEqual(links, ['https://projects4.me']);
});

test('a replace keeps the ids of the doc\'s blocks at the same places, when the types match', OPTIONS, async (t) => {
	const { gaia, server } = await setup(t);
	const stored = ydocWith(element('heading', { blockId: 'h00000000001', level: 1 }, ['Old']), element('paragraph', { blockId: 'p00000000001' }, ['old text']));
	writeSchemaVersion(stored, SCHEMA_VERSION);
	gaia.addContent({ docId: 'doc-1', projectId: 'project-1', state: Buffer.from(Y.encodeStateAsUpdate(stored)).toString('base64') });

	const answer = await put(server, 'doc-1', { format: 'markdown', content: '# New\n\n- a list\n\nnew text', mode: 'replace' });

	assert.equal(answer.status, 200);
	const ids = savedBlocks(gaia).map((block) => [block.type, block.attrs.blockId]);
	assert.deepEqual(ids[0], ['heading', 'h00000000001']);
	assert.equal(ids[1][0], 'bulletList');
	assert.notEqual(ids[1][1], 'p00000000001', 'a block of another type gets a new id');
	assert.equal(ids[2][0], 'paragraph');
	assert.notEqual(ids[2][1], 'p00000000001');
});
