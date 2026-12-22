import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.cookie-safety.js';

function decodeChunkedBody(buf) {
	const chunks = [];
	let pos = 0;
	while (pos < buf.length) {
		const nl = buf.indexOf('\r\n', pos);
		if (nl === -1) break;
		const size = parseInt(buf.subarray(pos, nl).toString('ascii').split(';')[0], 16);
		if (!Number.isFinite(size) || size === 0) break;
		const start = nl + 2;
		chunks.push(buf.subarray(start, start + size));
		pos = start + size + 2;
	}
	return Buffer.concat(chunks).toString('utf8');
}

/** Send `text` and resolve with everything the server answers before it closes. */
async function rawExchange(port, text) {
	const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
	socket.setTimeout(5000, () => socket.destroy(new Error('raw HTTP response deadline')));
	let answer = '';
	for await (const chunk of socket) answer += chunk;
	return answer;
}

function rawHttp(port, method, path, extraHeaders, encoding = 'utf8', body = '') {
	return new Promise((resolve, reject) => {
		let bytes = Buffer.alloc(0);
		let settled = false;
		const lines = [
			method + ' ' + path + ' HTTP/1.1',
			'Host: 127.0.0.1:' + port,
			'Connection: close',
			...(method === 'POST' ? ['Content-Length: ' + Buffer.byteLength(body, encoding)] : []),
			...extraHeaders,
			'', body
		];
		const socket = net.connect(port, '127.0.0.1', () => {
			socket.write(Buffer.from(lines.join('\r\n'), encoding));
		});
		socket.on('data', chunk => { bytes = Buffer.concat([bytes, chunk]); });
		socket.on('end', () => {
			if (settled) return;
			settled = true;
			const end = bytes.indexOf('\r\n\r\n');
			if (end === -1) { reject(new Error('response ended before headers')); return; }
			const head = bytes.subarray(0, end).toString('latin1');
			const status = Number(head.match(/^HTTP\/1\.1 (\d+)/)?.[1]);
			const rawBody = bytes.subarray(end + 4);
			const body = /\r\ntransfer-encoding:\s*chunked/i.test(head)
				? decodeChunkedBody(rawBody)
				: rawBody.toString('utf8');
			resolve({ status, head, body });
		});
		socket.on('error', error => { if (!settled) { settled = true; reject(error); } });
		socket.setTimeout(5000, () => {
			socket.destroy();
			if (!settled) { settled = true; reject(new Error('raw HTTP response deadline')); }
		});
	});
}

function decodeUnmaskedTextFrames(buf) {
	const frames = [];
	let offset = 0;
	while (offset + 2 <= buf.length) {
		const opcode = buf[offset] & 0x0f;
		const masked = (buf[offset + 1] & 0x80) !== 0;
		let len = buf[offset + 1] & 0x7f;
		let head = 2;
		if (len === 126) {
			if (offset + 4 > buf.length) break;
			len = buf.readUInt16BE(offset + 2);
			head = 4;
		} else if (len === 127) {
			if (offset + 10 > buf.length) break;
			len = Number(buf.readBigUInt64BE(offset + 2));
			head = 10;
		}
		if (masked) head += 4;
		if (offset + head + len > buf.length) break;
		if (opcode === 0x01) {
			frames.push(buf.subarray(offset + head, offset + head + len).toString('utf8'));
		}
		offset += head + len;
	}
	return frames;
}

// Where `char` is signed, uWebSockets.js removes the bytes >= 0x80 at both ends
// of a header value, so each padded name here arrives as `__Host-sid`. In the
// last header the real cookie opens a line too, and nothing tells the two
// apart. The Linux arm64 binary keeps the bytes: the padded name then arrives
// beside the real cookie, and `sid` is what a cutting binary leaves.
const lookAlikes = ['\u00a0', '\u2000', '\u3000'].flatMap(pad => [
	{ pad, cookie: pad + '__Host-sid=evil; __Host-sid=real; other=keep', sid: 'real' },
	{ pad, cookie: 'other=keep; __Host-sid=real\r\nCookie: ' + pad + '__Host-sid=evil', sid: 'real' },
	{ pad, cookie: pad + '__Host-sid=evil\r\nCookie: __Host-sid=real; other=keep', sid: undefined }
]);

/** Whether this platform's binary leaves a leading U+00A0 on a header value. */
async function keepsPadding(port) {
	const bag = await rawUpgradeChoice(port, '\u00a0probe=1', '*');
	expect([{ probe: '1' }, { '\u00a0probe': '1' }]).toContainEqual(bag);
	return Object.hasOwn(bag, '\u00a0probe');
}

function lookAlikeBag({ pad, sid }, kept) {
	if (kept) return { other: 'keep', '__Host-sid': 'real', [pad + '__Host-sid']: 'evil' };
	return { other: 'keep', ...(sid && { '__Host-sid': sid }) };
}

function rawUpgradeChoice(port, cookieHeader, cookieName, encoding = 'utf8') {
	return new Promise((resolve, reject) => {
		let bytes = Buffer.alloc(0);
		let settled = false;
		const lines = [
			'GET /ws HTTP/1.1',
			'Host: 127.0.0.1:' + port,
			'Origin: http://127.0.0.1:' + port,
			'Upgrade: websocket',
			'Connection: Upgrade',
			'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
			'Sec-WebSocket-Version: 13',
			'Cookie: ' + cookieHeader,
			'X-Cookie-Name: ' + cookieName,
			'', ''
		];
		const socket = net.connect(port, '127.0.0.1', () => {
			socket.write(Buffer.from(lines.join('\r\n'), encoding));
		});
		const finish = (err, value) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			if (err) reject(err);
			else resolve(value);
		};
		socket.on('data', chunk => {
			bytes = Buffer.concat([bytes, chunk]);
			const end = bytes.indexOf('\r\n\r\n');
			if (end === -1) return;
			const head = bytes.subarray(0, end).toString('latin1');
			const status = Number(head.match(/^HTTP\/1\.1 (\d+)/)?.[1]);
			if (status !== 101) { finish(new Error('unexpected upgrade status ' + status)); return; }
			const payload = bytes.subarray(end + 4);
			for (const text of decodeUnmaskedTextFrames(payload)) {
				let parsed;
				try { parsed = JSON.parse(text); } catch { continue; }
				if (parsed?.event === 'choice') { finish(null, parsed.data); return; }
			}
		});
		socket.on('error', err => finish(err));
		socket.on('end', () => finish(new Error('upgrade ended before choice frame')));
		socket.setTimeout(5000, () => finish(new Error('upgrade choice deadline')));
	});
}

function request(port, mode) {
	return new Promise((resolve, reject) => {
		let bytes = Buffer.alloc(0), settled = false;
		const socket = net.connect(port, '127.0.0.1', () => socket.write(
			'POST /__ws/auth HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nConnection: close\r\nContent-Length: 0\r\nX-Requested-With: XMLHttpRequest\r\nX-Cookie-Case: ' + mode + '\r\n\r\n'
		));
		socket.on('data', chunk => {
			bytes = Buffer.concat([bytes, chunk]);
			const end = bytes.indexOf('\r\n\r\n');
			if (end === -1 || settled) return;
			settled = true;
			socket.destroy();
			const raw = bytes.subarray(0, end).toString('latin1');
			resolve({ status: Number(raw.match(/^HTTP\/1\.1 (\d+)/)?.[1]), raw, bytes: bytes.subarray(0, end) });
		});
		socket.on('error', error => { if (!settled) { settled = true; reject(error); } });
		socket.on('end', () => { if (!settled) { settled = true; reject(new Error('response ended before headers')); } });
		socket.setTimeout(3000, () => { socket.destroy(); if (!settled) { settled = true; reject(new Error('cookie response deadline')); } });
	});
}
const lanes = [['a page', '/cookie-choice'], ['authenticate', '/__ws/auth'], ['the admin route', '/__realtime/echo']];

async function expectEcho(port, path) {
	const headers = ['Content-Type: application/json', 'X-Requested-With: XMLHttpRequest', 'X-Cookie-Case: echo'];
	const body = 'posted \u20ac';
	for (const [city, seen] of [['J\u00fclich', 'J\u00fclich'], ['L\u00f3d\u017a!', Buffer.from('L\u00f3d\u017a!').toString('latin1')]]) {
		const answer = await rawHttp(port, 'POST', path, [...headers, 'X-City: ' + city, 'Cookie: a=J\u00fcrgen; b=1 \u20ac; c=50%'], 'utf8', body);
		expect(answer.status).toBe(200);
		expect(JSON.parse(answer.body)).toEqual({ cookie: 'a=J\u00fcrgen; b=1 %E2%82%AC; c=50%', city: seen, body });
	}
}

const invalid = [
	...['name', 'raw', 'path', 'relative', 'domain'].flatMap(field => ['high', 'low'].map(part => field + '-' + part)),
	'expires-duck', 'expires-control', 'expires-invalid', 'expires-proxy', 'expires-null'
];
for (const surface of ['built', 'vite']) {
	(hasUWS ? describe : describe.skip)('cookie serialization over real ' + surface + ' HTTP', () => {
		let server;
		beforeAll(async () => {
			if (surface === 'built') server = await startRealRuntime({ variant: 'cookiesafety' });
			else {
				const dev = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*', authPathRateLimit: 0 } });
				server = { port: dev.port, stop: dev.close };
			}
		}, 400000);
		afterAll(async () => { await server?.stop(); });
		it('reads the first repeated cookie through authenticate and upgrade', async () => {
			const origin = 'http://127.0.0.1:' + server.port;
			const cookie = 'sample_choice=first; sample_choice=second';
			if (surface === 'built') {
				const route = await fetch(origin + '/cookie-choice', { headers: { cookie } });
				expect(route.status).toBe(200);
				expect(await route.text()).toBe('first');
			}
			const auth = await fetch(origin + '/__ws/auth', {
				method: 'POST',
				headers: { cookie, 'x-requested-with': 'XMLHttpRequest', 'x-cookie-case': 'read' }
			});
			expect(auth.status).toBe(200);
			expect(await auth.text()).toBe('first');
			const client = await connectRealClient('ws://127.0.0.1:' + server.port + '/ws', { headers: { cookie, origin } });
			try {
				const frame = await client.waitFor(f => f?.event === 'choice');
				expect(frame?.parsed.data).toBe('first');
			} finally {
				client.close();
			}
		});
		it('does not alias non-ASCII whitespace cookie prefixes onto __Host-sid', async () => {
			// uWS decodes HTTP header bytes as UTF-8 and trims leading high bytes at
			// the start of a header value, while Node http (vite) decodes as latin1.
			// Place the non-ASCII whitespace after a semicolon so the bytes reach
			// both SvelteKit's cookie parser and parseCookies verbatim.
			const encoding = surface === 'built' ? 'utf8' : 'latin1';
			const nbspCookie = 'other=1; \u00a0__Host-sid=evil; __Host-sid=real';
			if (surface === 'built') {
				const route = await rawHttp(
					server.port,
					'GET',
					'/cookie-choice?name=__Host-sid',
					['Cookie: ' + nbspCookie],
					encoding
				);
				expect(route.status).toBe(200);
				expect(route.body).toBe('real');
			}
			const auth = await rawHttp(
				server.port,
				'POST',
				'/__ws/auth',
				[
					'X-Requested-With: XMLHttpRequest',
					'X-Cookie-Case: read',
					'X-Cookie-Name: __Host-sid',
					'Cookie: ' + nbspCookie
				],
				encoding
			);
			expect(auth.status).toBe(200);
			expect(auth.body).toBe('real');
			expect(await rawUpgradeChoice(server.port, nbspCookie, '__Host-sid', encoding)).toBe('real');

			if (surface === 'built') {
				const enQuadCookie = 'other=1; \u2000__Host-sid=evil; __Host-sid=real';
				expect(await rawUpgradeChoice(server.port, enQuadCookie, '__Host-sid', 'utf8')).toBe('real');
				const routeEnQuad = await rawHttp(
					server.port,
					'GET',
					'/cookie-choice?name=__Host-sid',
					['Cookie: ' + enQuadCookie],
					'utf8'
				);
				expect([routeEnQuad.status, routeEnQuad.body]).toEqual([200, 'real']);
				const authEnQuad = await rawHttp(
					server.port,
					'POST',
					'/__ws/auth',
					[
						'X-Requested-With: XMLHttpRequest',
						'X-Cookie-Case: read',
						'X-Cookie-Name: __Host-sid',
						'Cookie: ' + enQuadCookie
					],
					'utf8'
				);
				expect([authEnQuad.status, authEnQuad.body]).toEqual([200, 'real']);
			}
		});
		it('trims ASCII space and tab but keeps lone U+00A0-padded names untrimmed through authenticate and upgrade', async () => {
			const encoding = surface === 'built' ? 'utf8' : 'latin1';

			const asciiPadded = 'other=1; \t __Host-sid \t = \t trimmed-ok \t ; tail=2';
			const authAscii = await rawHttp(
				server.port,
				'POST',
				'/__ws/auth',
				[
					'X-Requested-With: XMLHttpRequest',
					'X-Cookie-Case: read',
					'X-Cookie-Name: __Host-sid',
					'Cookie: ' + asciiPadded
				],
				encoding
			);
			expect(authAscii.status).toBe(200);
			expect(authAscii.body).toBe('trimmed-ok');
			expect(await rawUpgradeChoice(server.port, asciiPadded, '__Host-sid', encoding)).toBe('trimmed-ok');

			for (const [label, cookieHeader, expectedKey] of [
				['leading U+00A0', 'other=1; \u00a0__Host-sid=padded-only', '\u00a0__Host-sid'],
				['trailing U+00A0', 'other=1; __Host-sid\u00a0=padded-only', '__Host-sid\u00a0']
			]) {
				const authSingle = await rawHttp(
					server.port,
					'POST',
					'/__ws/auth',
					[
						'X-Requested-With: XMLHttpRequest',
						'X-Cookie-Case: read',
						'X-Cookie-Name: __Host-sid',
						'Cookie: ' + cookieHeader
					],
					encoding
				);
				expect(authSingle.status, label).toBe(200);
				expect(authSingle.body, label).toBe('');

				const authAll = await rawHttp(
					server.port,
					'POST',
					'/__ws/auth',
					[
						'X-Requested-With: XMLHttpRequest',
						'X-Cookie-Case: read-all',
						'Cookie: ' + cookieHeader
					],
					encoding
				);
				expect(authAll.status, label).toBe(200);
				const authBag = JSON.parse(authAll.body);
				expect(Object.hasOwn(authBag, '__Host-sid'), label).toBe(false);
				expect(authBag[expectedKey], label).toBe('padded-only');

				expect(await rawUpgradeChoice(server.port, cookieHeader, '__Host-sid', encoding), label).toBeNull();
				const upgradeBag = await rawUpgradeChoice(server.port, cookieHeader, '*', encoding);
				expect(Object.hasOwn(upgradeBag, '__Host-sid'), label).toBe(false);
				expect(upgradeBag[expectedKey], label).toBe('padded-only');
			}

			if (surface === 'built') {
				const enQuadLone = 'other=1; \u2000__Host-sid=padded-only';
				expect(await rawUpgradeChoice(server.port, enQuadLone, '__Host-sid', 'utf8'), 'leading U+2000').toBeNull();
				const enQuadBag = await rawUpgradeChoice(server.port, enQuadLone, '*', 'utf8');
				expect(Object.hasOwn(enQuadBag, '__Host-sid'), 'leading U+2000').toBe(false);
				expect(enQuadBag['\u2000__Host-sid'], 'leading U+2000').toBe('padded-only');
			}
		});
		if (surface === 'built') it('never reads a look-alike that opens the Cookie header as __Host-sid', async () => {
			const kept = await keepsPadding(server.port);
			for (const lookAlike of lookAlikes) {
				const { cookie } = lookAlike;
				const bag = lookAlikeBag(lookAlike, kept);
				const route = await rawHttp(server.port, 'GET', '/cookie-choice?name=__Host-sid', ['Cookie: ' + cookie]);
				const auth = await rawHttp(server.port, 'POST', '/__ws/auth', [
					'X-Requested-With: XMLHttpRequest',
					'X-Cookie-Case: read-all',
					'Cookie: ' + cookie
				]);
				expect([route.status, route.body], cookie).toEqual([200, bag['__Host-sid'] ?? '']);
				expect(JSON.parse(auth.body), cookie).toEqual(bag);
				expect(await rawUpgradeChoice(server.port, cookie, '*'), cookie).toEqual(bag);
			}
		});
		if (surface === 'built') it.each([
			['a=1; name=\u0141ukasz; theme=dark', '\u0141ukasz'],
			['name=a\u2013b; theme=dark', 'a\u2013b'],
			['theme=dark; name=5 \u20ac left', '5 \u20ac left'],
			['a=1; name=50% \u20ac; theme=dark', '50% \u20ac'],
			['a=1; name=caf%C3%A9 \ud83d\ude42; theme=dark', 'caf\u00e9 \ud83d\ude42'],
			['a=1; name=%E2%82\u20ac; theme=dark', '%E2%82\u20ac'],
			['a=\u20ac; name=J\u00fcrgen; name=\u20ac', 'J\u00fcrgen'],
			['a=1; __Host-sid=real; \u2000__Host-sid=evil; name=\u3000x', '\u3000x'],
			['a=1; name=x\ufffdy; theme=dark', 'x\ufffdy']
		])('serves Cookie: %s and reads the same text on every lane', async (cookie, expected) => {
			const route = await rawHttp(server.port, 'GET', '/cookie-choice?name=name', ['Cookie: ' + cookie]);
			expect([route.status, route.body]).toEqual([200, expected]);
			const auth = await rawHttp(server.port, 'POST', '/__ws/auth', [
				'X-Requested-With: XMLHttpRequest', 'X-Cookie-Case: read', 'X-Cookie-Name: name', 'Cookie: ' + cookie
			]);
			expect([auth.status, auth.body]).toEqual([200, expected]);
			expect(await rawUpgradeChoice(server.port, cookie, 'name')).toBe(expected);
		});
		if (surface === 'built') it('does not read a padded name as __Host-sid', async () => {
			const route = await rawHttp(server.port, 'GET', '/cookie-choice?name=__Host-sid', ['Cookie: other=1; \u2000__Host-sid=evil']);
			expect([route.status, route.body]).toEqual([200, '']);
		});
		if (surface === 'built') it('serves a header with bytes that are not UTF-8, and still refuses a bad Host', async () => {
			const cookie = 'Cookie: a=1; name=x\u00ffy; theme=dark';
			const route = await rawHttp(server.port, 'GET', '/cookie-choice?name=name', [cookie], 'latin1');
			expect([route.status, route.body]).toEqual([200, 'x\ufffdy']);
			const bad = await rawExchange(server.port, 'GET /cookie-choice HTTP/1.1\r\nHost: 127.0.0.1:99999\r\nConnection: close\r\n' + cookie + '\r\n\r\n');
			expect(bad).toMatch(/^HTTP\/1\.1 400 /);
		});
		if (surface === 'built') it.each(lanes)('hands the request to %s with its headers and body', (_lane, path) => expectEcho(server.port, path));
		it.each(invalid)('refuses %s before it reaches response headers', async mode => {
			const answer = await request(server.port, mode);
			expect(answer.status).toBe(500);
			expect(answer.raw).not.toMatch(/\r\n(?:set-cookie|x-injected):/i);
			const healthy = await request(server.port, 'valid');
			expect(healthy.status).toBe(200);
			expect(healthy.raw).toContain('safe=ok; Path=/');
		});
		it.each([
			['valid', 'safe=ok; Path=/'], ['encoded', 'safe=%F0%9F%99%82'],
			['relative', '; Path=/__ws/sub'], ['date-valid', '; Expires=Tue, 01 Jan 2030 00:00:00 GMT'],
			['date-tampered', '; Expires=Tue, 01 Jan 2030 00:00:00 GMT'],
			['date-subclass', '; Expires=Tue, 01 Jan 2030 00:00:00 GMT']
		])('preserves valid %s cookie bytes', async (mode, expected) => {
			const answer = await request(server.port, mode);
			expect(answer.status).toBe(200);
			expect(answer.raw).toContain(expected);
			expect(answer.raw).not.toMatch(/\r\nx-injected:/i);
		});
		if (surface === 'built') it('preserves valid paired Unicode in an unencoded native cookie', async () => {
			const answer = await request(server.port, 'paired');
			expect(answer.status).toBe(200);
			expect(answer.bytes.includes(Buffer.from('safe=\ud83d\ude42; Path=/'))).toBe(true);
		});
	});
}

(hasUWS ? describe : describe.skip)('cookie parsing over real createTestServer sockets', () => {
	let testServer;
	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		testServer = await createTestServer({ handler });
	});
	afterAll(async () => { await testServer?.close(); });

	it('hands the request to the admin route with its headers and body', () => expectEcho(testServer.port, '/__realtime/echo'));

	it('does not alias U+00A0 or U+2000 prefixed cookie names onto __Host-sid during upgrade', async () => {
		expect(await rawUpgradeChoice(testServer.port, 'other=1; \u00a0__Host-sid=evil; __Host-sid=real', '__Host-sid', 'utf8')).toBe('real');
		expect(await rawUpgradeChoice(testServer.port, 'other=1; \u2000__Host-sid=evil; __Host-sid=real', '__Host-sid', 'utf8')).toBe('real');
	});

	it('never reads a look-alike that opens the Cookie header as __Host-sid', async () => {
		const kept = await keepsPadding(testServer.port);
		for (const lookAlike of lookAlikes) {
			expect(await rawUpgradeChoice(testServer.port, lookAlike.cookie, '*'), lookAlike.cookie)
				.toEqual(lookAlikeBag(lookAlike, kept));
		}
	});

	it('trims ASCII space and tab but keeps lone U+00A0 and U+2000 padded names untrimmed during upgrade', async () => {
		expect(await rawUpgradeChoice(testServer.port, 'other=1; \t __Host-sid \t = \t trimmed-ok \t ; tail=2', '__Host-sid', 'utf8')).toBe('trimmed-ok');

		for (const [label, cookieHeader, expectedKey] of [
			['leading U+00A0', 'other=1; \u00a0__Host-sid=padded-only', '\u00a0__Host-sid'],
			['trailing U+00A0', 'other=1; __Host-sid\u00a0=padded-only', '__Host-sid\u00a0'],
			['leading U+2000', 'other=1; \u2000__Host-sid=padded-only', '\u2000__Host-sid']
		]) {
			expect(await rawUpgradeChoice(testServer.port, cookieHeader, '__Host-sid', 'utf8'), label).toBeNull();
			const bag = await rawUpgradeChoice(testServer.port, cookieHeader, '*', 'utf8');
			expect(Object.hasOwn(bag, '__Host-sid'), label).toBe(false);
			expect(bag[expectedKey], label).toBe('padded-only');
		}
	});
});
