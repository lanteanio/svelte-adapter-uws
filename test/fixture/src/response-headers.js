export function headerResponse(upstream, policy) {
	if (policy === 'nominated' || policy === 'nominated-head') {
		return new Response(policy === 'nominated-head' ? 'relay response' : null, {
			status: policy === 'nominated-head' ? 200 : 304,
			headers: { connection: 'Content-Length, Set-Cookie', 'content-length': '123', 'set-cookie': 'hidden=secret', 'x-kept': 'visible' }
		});
	}
	if (upstream) return fetch(upstream);
	const headers = new Headers({
		'content-type': 'text/plain',
		'transfer-encoding': 'chunked',
		connection: 'keep-alive, X-Private, x-other',
		'keep-alive': 'timeout=7',
		'proxy-connection': 'keep-alive',
		upgrade: 'h2c',
		'http2-settings': 'AAMAAABkAAQAAP__',
		te: 'trailers',
		trailer: 'x-sum',
		'x-private': 'hidden',
		'x-other': 'hidden',
		'x-kept': 'visible',
		'x-latin1': '\u00e9',
		'x-upstream-utf8': '\u00c3\u00a9'
	});
	headers.append('set-cookie', 'a=\u00e9');
	headers.append('set-cookie', 'b=\u00c3\u00a9');
	return new Response('relay response', { headers });
}
