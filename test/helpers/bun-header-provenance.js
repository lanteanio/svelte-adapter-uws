/* global Bun */
const server = Bun.serve({
	hostname: '127.0.0.1', port: 0, development: false,
	fetch(request) {
		let authorizationValues = null;
		try { authorizationValues = request.headers.getAll('authorization'); } catch {}
		return Response.json({
			headers: request.headers.toJSON(), count: request.headers.count,
			authorizationValues, rawHeaders: request.rawHeaders ?? null
		});
	}
});
console.log(server.port);
