// The same answers from uWebSockets.js and SvelteKit alone, without an adapter
// and without anything an adapter protects. What a path costs here is what the
// library and the framework cost. Started in the folder of a build.

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const build = process.cwd(), require = createRequire(path.join(build, 'index.js'));
const uWS = require('uWebSockets.js');
const load = (/** @type {string} */ file) => import(pathToFileURL(path.join(build, file)).href);
const { server } = await load('server/manifest.js');
await server.init({ env: /** @type {any} */ (process.env) });

const port = Number(process.env.PORT), origin = process.env.ORIGIN ?? '', decoder = new TextDecoder();
const options = process.env.SSL_CERT ? { cert_file_name: process.env.SSL_CERT, key_file_name: process.env.SSL_KEY } : undefined;
const app = options ? uWS.SSLApp(options) : uWS.App();

for (const name of ['1k.txt', '10k.txt', '1m.txt']) {
	const body = readFileSync(path.join(build, 'client', name)), etag = `W/"${body.length}"`;
	app.get('/' + name, (/** @type {any} */ res, /** @type {any} */ req) => {
		res.cork(() => {
			if (req.getHeader('if-none-match') === etag) { res.writeStatus('304 Not Modified').writeHeader('etag', etag).endWithoutBody(); return; }
			const range = /^bytes=(\d+)-(\d+)$/.exec(req.getHeader('range'));
			if (range !== null) {
				res.writeStatus('206 Partial Content').writeHeader('content-range', `bytes ${range[1]}-${range[2]}/${body.length}`).end(body.subarray(Number(range[1]), Number(range[2]) + 1));
				return;
			}
			res.writeHeader('content-type', 'text/plain').writeHeader('etag', etag).end(body);
		});
	});
}

/** @type {Record<string, (ws: any, message: any, data: ArrayBuffer) => void>} */
const operations = {
	none() {},
	nobody(_ws, message) { app.publish('nobody', wrap('message', message)); },
	raw(ws, _message, data) { ws.send(data, false); },
	send(ws, message) { ws.send(wrap('echo', message), false); },
	publish(_ws, message) { app.publish('bench', wrap('message', message)); },
	topics(_ws, message) { app.publish('bench:' + (Number(message.n) % message.of), wrap('message', message)); }
};
const wrap = (/** @type {string} */ event, /** @type {any} */ data) => '{"topic":"bench","event":"' + event + '","data":' + JSON.stringify(data) + '}';

app.ws('/ws', {
	maxPayloadLength: 1024 * 1024, idleTimeout: 120, maxBackpressure: 1024 * 1024,
	open(/** @type {any} */ ws) { ws.send('{"type":"welcome"}'); },
	message(/** @type {any} */ ws, /** @type {ArrayBuffer} */ data, /** @type {boolean} */ isBinary) {
		if (isBinary) { ws.send(data, true); return; }
		const message = JSON.parse(decoder.decode(data));
		if (message.op !== undefined) operations[message.op](ws, message, data);
		else if (message.type === 'subscribe') {
			ws.subscribe(message.topic);
			ws.send('{"type":"subscribed","topic":"' + message.topic + '","ref":' + message.ref + '}');
		} else if (message.type === 'unsubscribe') ws.unsubscribe(message.topic);
		else if (message.type === 'subscribe-batch') for (const topic of message.topics) {
			ws.subscribe(topic);
			ws.send('{"type":"subscribed","topic":"' + topic + '","ref":' + message.ref + '}');
		} else if (message.type === 'resume') ws.send('{"type":"resumed"}');
	}
});

app.any('/*', (/** @type {any} */ res, /** @type {any} */ req) => {
	const method = req.getMethod().toUpperCase(), query = req.getQuery(), url = origin + req.getUrl() + (query ? '?' + query : '');
	/** @type {Record<string, string>} */
	const headers = {};
	req.forEach((/** @type {string} */ key, /** @type {string} */ value) => { headers[key] = value; });
	let gone = false;
	res.onAborted(() => { gone = true; });
	const answer = async (/** @type {Buffer | undefined} */ body) => {
		const response = await server.respond(new Request(url, { method, headers, body: /** @type {any} */ (body) }), { getClientAddress: () => '127.0.0.1', platform: { publish: (/** @type {string} */ _topic, /** @type {string} */ event, /** @type {any} */ data) => app.publish('bench', wrap(event, data)) } });
		const bytes = response.body === null ? null : await response.arrayBuffer();
		if (gone) return;
		res.cork(() => {
			res.writeStatus(String(response.status));
			for (const [key, value] of response.headers) if (key !== 'content-length') res.writeHeader(key, value);
			if (bytes === null) res.endWithoutBody(...(response.status === 204 ? [] : [0]));
			else res.end(bytes);
		});
	};
	if (method !== 'POST') { void answer(undefined); return; }
	/** @type {Buffer[]} */
	const parts = [];
	res.onData((/** @type {ArrayBuffer} */ chunk, /** @type {boolean} */ last) => {
		parts.push(Buffer.from(chunk.slice(0)));
		if (last) void answer(Buffer.concat(parts));
	});
});
app.listen('127.0.0.1', port, () => {});
