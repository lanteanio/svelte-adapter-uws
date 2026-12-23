// The visitor: runs in a container beside the proxy and checks what a browser
// would see through it. Prints one JSON line per check. run.js starts it and
// reloads the proxy and restarts the app when asked through stdin.

import { createHash, randomBytes } from 'node:crypto';
import https from 'node:https';
import { networkInterfaces } from 'node:os';
import readline from 'node:readline';
import WebSocket from 'ws';

const HOST = 'example.com';
const ORIGIN = 'https://' + HOST;
const agent = new https.Agent({ keepAlive: true });
const ownAddress = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal).address;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One HTTPS request. `onChunk` sees the body as it arrives. */
function request(path, { method = 'GET', headers = {}, body, onChunk } = {}) {
	return new Promise((resolve, reject) => {
		const req = https.request({ host: HOST, port: 443, path, method, headers, agent }, (res) => {
			const chunks = [];
			res.on('data', (chunk) => { chunks.push(chunk); onChunk?.(chunk); });
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
			res.on('error', reject);
		});
		req.setTimeout(60000, () => req.destroy(new Error('no answer within 60 s: ' + path)));
		req.on('error', reject);
		req.end(body);
	});
}

/** A plain WebSocket that remembers the events it received. */
async function socket(topic) {
	const ws = new WebSocket('wss://' + HOST + '/ws', { origin: ORIGIN });
	const events = [];
	ws.on('message', (data, binary) => { if (!binary) events.push(JSON.parse(data.toString())); });
	ws.on('error', () => {});
	await new Promise((resolve, reject) => {
		ws.once('open', resolve);
		ws.once('unexpected-response', (_, res) => reject(new Error('WebSocket refused with status ' + res.statusCode)));
		ws.once('error', reject);
	});
	if (topic) {
		ws.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
		await until(() => events.some((e) => e.type === 'subscribed' && e.topic === topic), 10000, 'subscription of ' + topic);
	}
	return { ws, events, broadcast: (event, to) => ws.send(JSON.stringify({ type: 'broadcast', topic: to, event, payload: {} })) };
}

async function until(test, ms, what) {
	const end = Date.now() + ms;
	while (!(await test())) {
		if (Date.now() > end) throw new Error('waited ' + ms / 1000 + ' s for ' + what);
		await sleep(50);
	}
}

const answers = readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
/** Ask run.js to do something to the containers and wait until it is done. */
async function ask(action) {
	console.log(JSON.stringify({ ask: action }));
	await answers.next();
}

const checks = {
	async 'a page opens over HTTPS'() {
		const page = await request('/');
		expect(page.status === 200 && page.body.includes('hello from ssr'), `status ${page.status}`);
	},
	async 'a form is accepted from the site and refused from another one'() {
		const post = (origin) => request('/ssr-echo', {
			method: 'POST', body: 'name=value',
			headers: { origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': 10 }
		});
		const own = await post(ORIGIN);
		expect(own.status === 200 && own.body.toString() === 'name=value', `own origin: status ${own.status}`);
		const other = await post('https://other.example');
		expect(other.status === 403, `other origin: status ${other.status}`);
	},
	async 'the app sees the address of the visitor, also when the visitor forges one'() {
		for (const headers of [{}, { 'x-forwarded-for': '203.0.113.9' }, { 'x-forwarded-for': '203.0.113.9, 127.0.0.1' }]) {
			const { body } = await request('/client-address', { headers });
			expect(JSON.parse(body).address === ownAddress, `${body} instead of ${ownAddress}, sent ${JSON.stringify(headers)}`);
		}
	},
	async 'a streamed response arrives piece by piece'() {
		let first;
		const id = 'proxy-' + randomBytes(4).toString('hex');
		const arrived = new Promise((resolve) => { first = resolve; });
		const whole = request('/response-stream?id=' + id, { onChunk: first });
		// The second piece is written only after this release, so the first one
		// can only be here already if the proxy passed it on by itself.
		const early = await Promise.race([arrived.then(() => true), sleep(5000)]);
		await request('/response-stream?mode=release&id=' + id);
		const { body } = await whole;
		expect(body.toString() === 'shell\nresolved\n', `body ${JSON.stringify(body.toString().slice(0, 60))}`);
		expect(early === true, 'the first piece was held back until the response ended');
	},
	async 'a large upload goes through'() {
		const body = randomBytes(15 * 1024 * 1024);
		const { status, body: answer } = await request('/upload-digest', {
			method: 'POST', body, headers: { origin: ORIGIN, 'content-type': 'application/octet-stream', 'content-length': body.length }
		});
		const sha256 = createHash('sha256').update(body).digest('hex');
		expect(status === 200 && JSON.parse(answer).sha256 === sha256, `status ${status}, answer ${answer.toString().slice(0, 200)}`);
	},
	async 'two visitors see each other\'s update'() {
		const [a, b] = [await socket('room'), await socket('room')];
		a.broadcast('from-a', 'room');
		b.broadcast('from-b', 'room');
		for (const { events } of [a, b]) {
			await until(() => ['from-a', 'from-b'].every((name) => events.some((e) => e.event === name)), 10000, 'both updates');
		}
		a.ws.close();
		b.ws.close();
	},
	async 'a silent connection stays open for longer than two minutes'() {
		const quiet = await socket('quiet');
		let closed = null;
		quiet.ws.on('close', (code) => { closed ??= code; });
		const start = Date.now();
		while (closed === null && Date.now() - start < 140000) await sleep(500);
		expect(closed === null, `closed with ${closed} after ${Math.round((Date.now() - start) / 1000)} s`);
		const sender = await socket();
		sender.broadcast('after-silence', 'quiet');
		await until(() => quiet.events.some((e) => e.event === 'after-silence'), 10000, 'an update after the silence');
		quiet.ws.close();
		sender.ws.close();
	},
	async 'a page with a 12 KB Link header arrives'() {
		const { status, headers } = await request('/hold?link=12000');
		expect(status === 200 && headers.link?.length === 12000, `status ${status}, ${headers.link?.length} characters`);
	},
	async 'forms sent while the app hangs are answered'() {
		const post = () => request('/hold?wait=500', { method: 'POST', headers: { origin: ORIGIN, 'content-length': 0 } }).then(({ status }) => status, (error) => error.code ?? error.message);
		const posts = () => Promise.all(Array.from({ length: 20 }, post));
		// Twenty connections from the proxy to the app, idle until the app has
		// hung long enough to find all of them past its own limit of 10 seconds.
		await posts();
		await sleep(7000);
		await ask('hang-app');
		await sleep(3500);
		const start = Date.now();
		const answers = await posts();
		expect(Date.now() - start > 1000, 'the app did not hang');
		expect(answers.every((status) => status === 200), answers.join(' '));
	},
	async 'clients come back after a reload of the proxy and a restart of the app'() {
		// The client of the package, on a socket that names the site as its
		// origin the way a browser does.
		globalThis.WebSocket = class extends WebSocket {
			constructor(url, protocols) { super(url, protocols, { origin: ORIGIN }); }
		};
		const { connect, on, status } = await import('../../src/client.js');
		const connection = connect({ url: 'wss://' + HOST + '/ws' });
		let state;
		let last;
		status.subscribe((value) => { state = value; });
		on('lobby').subscribe((value) => { if (value) last = value.event; });
		const live = async (event) => {
			await until(async () => {
				if (state !== 'open') return false;
				const sender = await socket().catch(() => null);
				sender?.broadcast(event, 'lobby');
				await sleep(300);
				sender?.ws.close();
				return last === event;
			}, 60000, `"${event}" (status ${state})`);
		};
		await live('before');
		const traefik = process.argv[2] === 'traefik';
		const revision = async () => (await request('/healthz')).headers['x-proxy-revision'];
		if (traefik) expect(await revision() === undefined, 'unexpected revision before the reload');
		await ask('reload-proxy');
		if (traefik) await until(async () => await revision() === 'second', 15000, 'the new Traefik configuration');
		await live('after-proxy-reload');
		await ask('restart-app');
		await live('after-app-restart');
		connection.close();
	}
};

function expect(ok, message) {
	if (!ok) throw new Error(message);
}

/** Wait until the proxy and the app behind it answer. */
async function ready() {
	let last;
	await until(() => request('/healthz').then(({ status }) => { last = 'status ' + status; return status === 200; }, (error) => { last = error.message; return false; }), 60000, 'the first answer')
		.catch((error) => { throw new Error(`${error.message} (last: ${last})`); });
}

let failed = 0;
const run = async (name, fn) => {
	try {
		await fn();
		console.log(JSON.stringify({ check: name, ok: true }));
	} catch (error) {
		failed++;
		console.log(JSON.stringify({ check: name, ok: false, error: error.message }));
	}
};
await run('the proxy starts and reaches the app', ready);
if (!failed) {
	// The last two hold up or restart the app, which would disturb the others.
	const names = Object.keys(checks);
	const alone = names.splice(-2);
	await Promise.all(names.map((name) => run(name, checks[name])));
	for (const name of alone) await run(name, checks[name]);
}
process.exit(failed ? 1 : 0);
