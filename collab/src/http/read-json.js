/**
 * Reads a request's JSON body, up to a size limit.
 */

/**
 * This function reads a JSON body. A body over `maxBytes` is not read
 * further.
 *
 * @method readJson
 * @param {IncomingMessage} request
 * @param {Number} maxBytes
 * @returns {Promise<{body: Object|null, tooLarge: Boolean}>} body is null when it is not a JSON object
 * @public
 */
function readJson(request, maxBytes) {
	return new Promise((resolve) => {
		const chunks = [];
		let size = 0;
		request.on('data', (chunk) => {
			size += chunk.length;
			if (size > maxBytes) {
				request.removeAllListeners('data');
				request.pause();
				return resolve({ body: null, tooLarge: true });
			}
			chunks.push(chunk);
		});
		request.on('end', () => {
			try {
				const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
				resolve({ body: body !== null && typeof body === 'object' && !Array.isArray(body) ? body : null, tooLarge: false });
			} catch (_error) {
				resolve({ body: null, tooLarge: false });
			}
		});
		request.on('error', () => resolve({ body: null, tooLarge: false }));
	});
}

module.exports = { readJson };
