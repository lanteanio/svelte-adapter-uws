// The dev dashboard against the real dev plugin in a real Vite dev server:
// real HTTP requests through Vite's middleware stack, a real ws client whose
// subscription shows up in the streamed snapshot, and the loopback gate probed
// with the forged headers a hostile page would send. The pure pieces (the
// access gate, the escaper, the accept guard) are additionally pinned as units,
// and the accept guard's unit is the SAME function the page embeds - the
// render asserts the source travels into the document.

import { describe, it, expect, afterEach } from 'vitest';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';
import uws from '../src/vite.js';
import { bootViteDev, APP_STATUS } from './helpers/vite-dev.js';
import {
	renderAppShell,
	createDashboardSnapshots,
	checkDashboardAccess,
	inlineJsonForHtml,
	acceptSnapshot,
	registerDashboardContributor,
	dashboardContributors
} from '../src/dev-dashboard.js';

const servers = [];
const sockets = [];
const requests = [];
const unsubscribers = [];

afterEach(async () => {
	for (const undo of unsubscribers.splice(0)) undo();
	for (const ws of sockets.splice(0)) {
		try { ws.terminate(); } catch { /* already closed */ }
	}
	// The client side of an open SSE stream, so a test that fails before its
	// own destroy leaves no request behind; Vite's close destroys the server
	// side of every socket it still holds.
	for (const req of requests.splice(0)) {
		try { req.destroy(); } catch { /* already gone */ }
	}
	for (const server of servers.splice(0).reverse()) await server.close();
});

async function bootDev(pluginOptions = {}) {
	const server = await bootViteDev({ pluginOptions: { allowedOrigins: '*', ...pluginOptions }, handler: { open() {} } });
	servers.push(server);
	await new Promise((resolve) => setTimeout(resolve, 20));
	return server;
}

/**
 * One dashboard request with controllable Host/Origin, resolving to status,
 * headers, and the full body. `subPath` is appended to `base`.
 */
function fetchDash(port, subPath, { host = `localhost:${port}`, origin, method = 'GET', body, base = '/__uws/dashboard' } = {}) {
	return new Promise((resolve, reject) => {
		const headers = { host };
		if (origin !== undefined) headers.origin = origin;
		if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
		const req = httpRequest({
			host: '127.0.0.1',
			port,
			path: base + subPath,
			method,
			headers
		}, (res) => {
			let data = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => { data += chunk; });
			res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
		});
		req.once('error', reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

async function openDashboardStream(port) {
	const req = httpRequest({
		host: '127.0.0.1',
		port,
		path: '/__uws/dashboard/events',
		headers: { host: `localhost:${port}`, accept: 'text/event-stream', 'sec-fetch-site': 'same-origin' }
	});
	requests.push(req);
	const response = once(req, 'response');
	req.end();
	return (await response)[0];
}

async function* snapshotFrames(response) {
	let data = '';
	for await (const line of createInterface({ input: response })) {
		if (line.startsWith('data: ')) data += line.slice(6);
		else if (!line && data) {
			yield JSON.parse(data);
			data = '';
		}
	}
}

/** The embedded snapshot JSON, extracted and parsed from a rendered page. */
function embeddedSnapshot(html) {
	const match = html.match(/<script type="application\/json" id="uws-dash-snapshot">([\s\S]*?)<\/script>/);
	expect(match, 'the page must embed its snapshot').toBeTruthy();
	return { raw: match[1], snapshot: JSON.parse(match[1]) };
}

describe('the dev dashboard units', () => {
	it('accepts only strictly newer sequence numbers, and ships that exact guard to the page', () => {
		expect(acceptSnapshot(2, 3)).toBe(true);
		expect(acceptSnapshot(3, 3)).toBe(false);
		expect(acceptSnapshot(3, 2)).toBe(false);
		expect(acceptSnapshot(-Infinity, 1)).toBe(true);
		expect(acceptSnapshot(3, '4')).toBe(false);
		expect(acceptSnapshot(3, NaN)).toBe(false);
		// The page runs THIS function, not a re-spelling of it: the render
		// embeds its source, so the unit above is the browser's behavior.
		const html = renderAppShell({ seq: 1 }, { live: true, basePath: '/__uws/dashboard' });
		expect(html).toContain(acceptSnapshot.toString());
	});

	it('escapes the three characters that can break out of an inline JSON block', () => {
		const out = inlineJsonForHtml({ a: '</script><script>alert(1)</script>', b: '\u2028\u2029' });
		expect(out).not.toContain('</script');
		expect(out).toContain('\\u003c/script>');
		expect(out).not.toMatch(/[\u2028\u2029]/);
		expect(out).toContain('\\u2028');
		expect(out).toContain('\\u2029');
		expect(JSON.parse(out)).toEqual({ a: '</script><script>alert(1)</script>', b: '\u2028\u2029' });
	});

	it('gates on socket, Host, and Origin, with the bracket and mapped spellings handled', () => {
		const ok = (input) => expect(checkDashboardAccess(input).allowed, JSON.stringify(input)).toBe(true);
		const no = (input) => expect(checkDashboardAccess(input).allowed, JSON.stringify(input)).toBe(false);

		ok({ remoteAddress: '127.0.0.1', host: 'localhost:5173' });
		ok({ remoteAddress: '::1', host: '[::1]:5173' });
		ok({ remoteAddress: '::ffff:127.0.0.1', host: '127.0.0.1:5173' });
		ok({ remoteAddress: '127.0.0.1', host: 'localhost' });
		ok({ remoteAddress: '127.0.0.1', host: 'localhost:5173', origin: 'http://localhost:5173' });
		ok({ remoteAddress: '127.0.0.1', host: 'localhost:5173', origin: 'http://[::1]:5173' });

		// The DNS-rebinding shape: a genuine loopback socket carrying the
		// attacker's Host or Origin.
		no({ remoteAddress: '127.0.0.1', host: 'attacker.example:5173' });
		no({ remoteAddress: '127.0.0.1', host: 'localhost:5173', origin: 'http://attacker.example' });
		// The rebinding names an attacker registers UNDER a 127-prefixed label:
		// a substring host check would pass these, and their address is the
		// attacker's to rebind. A complete-IPv4 parse refuses them.
		no({ remoteAddress: '127.0.0.1', host: '127.evil.com:5173' });
		no({ remoteAddress: '127.0.0.1', host: '127.0.0.1.attacker.example:5173' });
		no({ remoteAddress: '127.0.0.1', host: 'localhost:5173', origin: 'http://127.evil.com:5173' });
		no({ remoteAddress: '127.0.0.1', host: '127.0.0.256' });
		no({ remoteAddress: '127.0.0.1', host: '127.0.0' });
		// A full IPv4 anywhere in 127.0.0.0/8 is genuine loopback.
		ok({ remoteAddress: '127.0.0.1', host: '127.9.9.9:5173' });
		// A non-loopback socket never passes, whatever the headers claim.
		no({ remoteAddress: '192.168.1.50', host: 'localhost:5173' });
		no({ remoteAddress: undefined, host: 'localhost:5173' });
		// Malformed Host spellings fail closed.
		no({ remoteAddress: '127.0.0.1', host: '' });
		no({ remoteAddress: '127.0.0.1', host: '::1:5173' });
		no({ remoteAddress: '127.0.0.1', host: '[::1' });
		no({ remoteAddress: '127.0.0.1', host: 'localhost:5173:extra' });
		no({ remoteAddress: '127.0.0.1', host: 'localhost:5173', origin: 'not a url' });
	});

	it('recognizes browser navigation and same-origin dashboard requests', () => {
		const local = { remoteAddress: '127.0.0.1', host: 'localhost:5173' };
		for (const site of [undefined, 'none', 'same-origin']) {
			expect(checkDashboardAccess({ ...local, secFetchSite: site }).allowed).toBe(true);
		}
		for (const site of ['same-site', 'cross-site']) {
			expect(checkDashboardAccess({ ...local, secFetchSite: site }).allowed).toBe(false);
		}
	});

	it('stamps strictly increasing sequence numbers across every snapshot path', () => {
		const next = createDashboardSnapshots({
			now: () => 42,
			introspect: () => ({ connections: 0 }),
			topicCounts: () => new Map()
		});
		const a = next();
		const b = next();
		expect(b.seq).toBeGreaterThan(a.seq);
		expect(acceptSnapshot(a.seq, b.seq)).toBe(true);
		expect(acceptSnapshot(b.seq, a.seq)).toBe(false);
	});
});

describe('the dev dashboard endpoint against the real plugin', () => {
	it('serves the live page with the embedded snapshot to a loopback client', async () => {
		const { port } = await bootDev();
		const res = await fetchDash(port, '/');
		expect(res.status).toBe(200);
		expect(res.headers['content-type']).toContain('text/html');
		expect(res.headers['cache-control']).toBe('no-store');
		const { snapshot } = embeddedSnapshot(res.body);
		expect(snapshot.seq).toBeGreaterThanOrEqual(1);
		expect(snapshot.mode).toBe('dev');
		expect(snapshot.workers).toEqual({ expected: 1, reporting: 1 });
		expect(typeof snapshot.versions.adapter).toBe('string');
		expect(snapshot.introspect.connections).toBe(0);
		expect(res.body).toContain('"live":true');
	});

	it('refuses a forged Host, a foreign Origin, and a non-loopback story, draining the body first', async () => {
		const { port } = await bootDev();
		// The DNS-rebinding request: loopback socket, hostile Host - and a
		// request body, which must be drained or this 403 never arrives.
		const rebound = await fetchDash(port, '/', {
			host: 'attacker.example',
			method: 'POST',
			body: 'x'.repeat(256 * 1024)
		});
		expect(rebound.status).toBe(403);
		expect(rebound.body).toContain('loopback');

		const crossOrigin = await fetchDash(port, '/', { origin: 'http://attacker.example' });
		expect(crossOrigin.status).toBe(403);

		const wrongMethod = await fetchDash(port, '/', { method: 'POST', body: '' });
		expect(wrongMethod.status).toBe(405);
		expect(wrongMethod.headers.allow).toBe('GET');

		const unknown = await fetchDash(port, '/nope');
		expect(unknown.status).toBe(404);
	});

	it('serves the static report as an attachment rendered by the same path, live disabled', async () => {
		const { port } = await bootDev();
		const res = await fetchDash(port, '/report');
		expect(res.status).toBe(200);
		expect(res.headers['content-disposition']).toContain('attachment');
		expect(res.headers['content-disposition']).toContain('uws-diagnostic-report.html');
		const { snapshot } = embeddedSnapshot(res.body);
		expect(snapshot.seq).toBeGreaterThanOrEqual(1);
		expect(res.body).toContain('"live":false');
		// Self-contained: no external stylesheet, script src, or image URL.
		expect(res.body).not.toMatch(/<link|src=/);
	});

	it('answers snapshot fetches with strictly increasing sequences', async () => {
		const { port } = await bootDev();
		const first = JSON.parse((await fetchDash(port, '/snapshot')).body);
		const second = JSON.parse((await fetchDash(port, '/snapshot')).body);
		expect(second.seq).toBeGreaterThan(first.seq);
		expect(acceptSnapshot(second.seq, first.seq)).toBe(false);
	});

	it('shares one monotonic counter across the page, the report, and the fetch', async () => {
		const { port } = await bootDev();
		// Three DIFFERENT routes in order; a per-route counter would let a
		// later route hand back a number the earlier one already issued.
		const pageSeq = embeddedSnapshot((await fetchDash(port, '/')).body).snapshot.seq;
		const reportSeq = embeddedSnapshot((await fetchDash(port, '/report')).body).snapshot.seq;
		const fetchSeq = JSON.parse((await fetchDash(port, '/snapshot')).body).seq;
		expect(reportSeq).toBeGreaterThan(pageSeq);
		expect(fetchSeq).toBeGreaterThan(reportSeq);
		// Seeded from the clock, not zero, so a restart resumes above any
		// number an earlier session issued rather than colliding from zero.
		expect(pageSeq).toBeGreaterThan(1000);
	});

	it('leaves ordinary GET paths to Vite at a root WebSocket mount', async () => {
		const { port } = await bootDev({ path: '/' });
		for (const path of ['//', '/?page=1', '/items']) {
			expect((await fetchDash(port, path, { base: '' })).status, path).toBe(APP_STATUS);
		}
	});

	it('counts 32 live responses independently of completed requests and reuses a closed slot', async () => {
		const { port, httpServer } = await bootDev();
		const accepted = once(httpServer, 'request');
		const first = await openDashboardStream(port);
		const [request, response] = await accepted;
		if (!request.closed) {
			const completed = once(request, 'close');
			request.resume();
			await completed;
		}
		expect(first.statusCode).toBe(200);
		for (let i = 1; i < 32; i++) expect((await openDashboardStream(port)).statusCode).toBe(200);
		expect((await openDashboardStream(port)).statusCode).toBe(503);
		expect((await fetchDash(port, '/snapshot')).status).toBe(200);
		const released = once(response, 'close');
		first.destroy();
		await released;
		expect((await openDashboardStream(port)).statusCode).toBe(200);
		expect((await openDashboardStream(port)).statusCode).toBe(503);
	});

	it('skips updates for a full event stream until drain while another stream stays live', async () => {
		const { port, httpServer } = await bootDev();
		const accepted = once(httpServer, 'request');
		const slow = snapshotFrames(await openDashboardStream(port));
		const [, response] = await accepted;
		await slow.next();
		const live = snapshotFrames(await openDashboardStream(port));
		await live.next();

		// One SSE comment leaves just enough room for the next snapshot
		// to cross Node's high water mark while the socket is corked.
		const socket = response.socket;
		socket.cork();
		try {
			expect(response.write(':' + ' '.repeat(response.writableHighWaterMark - 64) + '\n\n')).toBe(true);
			const buffered = (await live.next()).value.seq;
			expect(response.writableNeedDrain).toBe(true);
			const length = response.writableLength;
			const skipped = (await live.next()).value.seq;
			expect(response.writableLength).toBe(length);
			const drained = once(response, 'drain');
			socket.uncork();
			await drained;
			expect((await slow.next()).value.seq).toBe(buffered);
			expect((await slow.next()).value.seq).toBeGreaterThan(skipped);
		} finally {
			if (socket.writableCorked) socket.uncork();
		}
	}, 12000);

	it('streams a real client subscription into the SSE frames', async () => {
		const { port } = await bootDev();

		// Open the stream first, as the browser would.
		const stream = await openDashboardStream(port);
		expect(stream.statusCode).toBe(200);
		expect(stream.headers['content-type']).toBe('text/event-stream');
		const frames = snapshotFrames(stream);
		const waitForFrame = async (predicate) => {
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline) {
				const { value, done } = await frames.next();
				if (done) break;
				if (predicate(value)) return value;
			}
			return null;
		};

		const initial = await waitForFrame((s) => s.seq >= 1);
		expect(initial, 'the stream must open with a snapshot frame').toBeTruthy();
		expect(initial.topics).toEqual([]);

		// A REAL ws client subscribes through the plugin's real socket path;
		// the next streamed snapshot must show the topic with its subscriber.
		const wsMod = await import('ws');
		const WebSocket = wsMod.WebSocket ?? wsMod.default;
		const client = new WebSocket('ws://127.0.0.1:' + port + '/ws');
		sockets.push(client);
		await new Promise((resolve, reject) => { client.on('open', resolve); client.on('error', reject); });
		client.send(JSON.stringify({ type: 'subscribe', topic: 'dashboard-feed' }));

		const withTopic = await waitForFrame((s) =>
			(s.topics || []).some((t) => t.topic === 'dashboard-feed' && t.subscribers === 1)
		);
		expect(withTopic, 'the subscription must appear in a streamed snapshot').toBeTruthy();
		expect(withTopic.introspect.connections).toBe(1);
		// Streamed frames carry the same monotonic counter as the fetch path.
		expect(withTopic.seq).toBeGreaterThan(initial.seq);

		stream.destroy();
	});

	it('renders contributor sections through the registry, hostile content escaped', async () => {
		const undo = registerDashboardContributor('cluster-health', () => ({
			nodes: 3,
			note: '</script><script>alert(1)</script>\u2028'
		}));
		unsubscribers.push(undo);

		const { port } = await bootDev();
		const json = JSON.parse((await fetchDash(port, '/snapshot')).body);
		expect(json.sections['cluster-health'].nodes).toBe(3);

		const page = await fetchDash(port, '/');
		const { raw, snapshot } = embeddedSnapshot(page.body);
		// The hostile payload survives as DATA and never as markup: the raw
		// block carries only the escaped spelling, and parsing it restores
		// the original string byte for byte.
		expect(raw).not.toContain('</script');
		expect(raw).toContain('\\u003c/script>');
		expect(raw).not.toMatch(/[\u2028\u2029]/);
		expect(snapshot.sections['cluster-health'].note).toBe('</script><script>alert(1)</script>\u2028');

		undo();
		expect(dashboardContributors().has('cluster-health')).toBe(false);
		const after = JSON.parse((await fetchDash(port, '/snapshot')).body);
		expect(after.sections['cluster-health']).toBeUndefined();
	});

	it('a broken contributor loses its section, never the dashboard', async () => {
		unsubscribers.push(registerDashboardContributor('broken', () => {
			throw new Error('contributor exploded');
		}));
		const { port } = await bootDev();
		const res = await fetchDash(port, '/snapshot');
		expect(res.status).toBe(200);
		const json = JSON.parse(res.body);
		expect(json.sections.broken.error).toContain('contributor exploded');
	});

	it('a contributor returning unserializable data loses its section, never the process', async () => {
		// A returned (not thrown) BigInt and a returned cycle both make
		// JSON.stringify throw. Without a serialization guard at build time,
		// the /snapshot and SSE-frame stringify - the latter in a timer
		// callback - would crash rather than the section absorbing it.
		unsubscribers.push(registerDashboardContributor('bigint', () => ({ n: 10n })));
		const cyclic = {};
		cyclic.self = cyclic;
		unsubscribers.push(registerDashboardContributor('cyclic', () => cyclic));

		const { port } = await bootDev();
		const res = await fetchDash(port, '/snapshot');
		expect(res.status).toBe(200);
		const json = JSON.parse(res.body);
		expect(json.sections.bigint.error).toBeTruthy();
		expect(json.sections.cyclic.error).toBeTruthy();
		// A healthy contributor alongside them is unaffected.
		const before = json.seq;
		const again = JSON.parse((await fetchDash(port, '/snapshot')).body);
		expect(again.seq).toBeGreaterThan(before);
	});

	it('answers its own path and the paths under it as written, and leaves the rest to the app', async () => {
		const { port } = await bootDev();
		expect((await fetchDash(port, '/')).status).toBe(200);
		expect((await fetchDash(port, '/report')).status).toBe(200);
		expect((await fetchDash(port, '/nope')).status).toBe(404);
		expect((await fetchDash(port, '?x=1')).status).toBe(200);
		expect((await fetchDash(port, '/snapshot?t=1')).status).toBe(200);
		// Vite's connect mounts each of these onto the dashboard path. They are
		// the app's, so neither the loopback gate nor the method check answers
		// them.
		for (const path of ['/__UWS/DASHBOARD', '/__uws/Dashboard/report', '/__uws/dashboard.json', '/__uws/dashboard.']) {
			expect((await fetchDash(port, '', { base: path })).status, path).toBe(APP_STATUS);
			expect((await fetchDash(port, '', { base: path, host: `192.168.1.50:${port}` })).status, path).toBe(APP_STATUS);
			expect((await fetchDash(port, '', { base: path, method: 'POST', body: 'x' })).status, path).toBe(APP_STATUS);
		}
	});

	it('honors dashboard: false and a custom mount path', async () => {
		const disabled = await bootDev({ dashboard: false });
		expect((await fetchDash(disabled.port, '')).status).toBe(APP_STATUS);

		const custom = await bootDev({ dashboard: { path: '/__diag' } });
		expect((await fetchDash(custom.port, '', { base: '/__diag' })).status).toBe(200);
		expect((await fetchDash(custom.port, '/snapshot', { base: '/__diag' })).status).toBe(200);
		expect((await fetchDash(custom.port, '')).status).toBe(APP_STATUS);

		// Trailing slashes on the option name the same mount, and the page's
		// own links resolve under it.
		const slashed = await bootDev({ dashboard: { path: '/__diag//' } });
		const page = await fetchDash(slashed.port, '', { base: '/__diag' });
		expect(page.status).toBe(200);
		expect(page.body).toContain('"basePath":"/__diag"');
		expect((await fetchDash(slashed.port, '/snapshot', { base: '/__diag' })).status).toBe(200);

		expect(() => uws({ handler: '/x', dashboard: 'yes' })).toThrow(/dashboard/);
		expect(() => uws({ handler: '/x', dashboard: { path: 'no-slash' } })).toThrow(/dashboard\.path/);
		// A protocol-relative `//host` is a URL, not a local path: the page
		// derives its stream and fetch URLs from it, so it must be refused.
		expect(() => uws({ handler: '/x', dashboard: { path: '//evil.example/x' } })).toThrow(/dashboard\.path/);
		// The collision holds whichever side carries a trailing slash.
		expect(() => uws({ handler: '/x', authPath: '/__diag/', dashboard: { path: '/__diag/' } })).toThrow(/collides/);
		expect(() => uws({ handler: '/x', path: '/__diag/', dashboard: { path: '/__diag' } })).toThrow(/collides/);
		expect(() => uws({ handler: '/x', authPath: '/__diag//', dashboard: { path: '/__diag' } })).toThrow(/collides/);
	});
});
