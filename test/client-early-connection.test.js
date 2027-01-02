// A page can open the shared socket while its HTML is read. The script of the
// page runs here as it is written into the HTML, then the client takes the
// socket over, or closes it and opens its own.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { earlyScript } from '../src/early-connection.js';

const WELCOME = '{"type":"welcome","wireRevision":1,"sessionId":"test"}';

class FakeSocket {
	static all = [];
	constructor(url) {
		this.url = new URL(url).href;
		this.readyState = 0;
		this.sent = [];
		FakeSocket.all.push(this);
	}
	send(data) { this.sent.push(JSON.parse(data)); }
	close() { if (this.readyState < 2) this.readyState = 2; }
	emit(type, event = {}) { this['on' + type]?.({ type, ...event }); }
	open() { this.readyState = 1; this.emit('open'); this.emit('message', { data: WELCOME }); }
	event(topic, data) { this.emit('message', { data: JSON.stringify({ topic, event: 'x', data }) }); }
	end(code) { this.readyState = 3; this.emit('close', { code, reason: '' }); }
}

const sockets = FakeSocket.all;
let page, client, attempts;

/** Run the inline script of the page, as the browser does before any module. */
function readHtml(path = '/ws') {
	new Function('window', 'location', 'WebSocket', 'addEventListener', earlyScript(path))(
		page, page.location, FakeSocket, page.addEventListener.bind(page));
}

beforeEach(async () => {
	vi.useFakeTimers();
	vi.resetModules();
	sockets.length = 0;
	// In a browser the window is the global object.
	page = Object.assign(new EventTarget(), { location: { protocol: 'https:', host: 'app.test', origin: 'https://app.test' } });
	Object.defineProperty(globalThis, '__wsEarly', {
		configurable: true, get: () => page.__wsEarly, set: (value) => { page.__wsEarly = value; }
	});
	vi.stubGlobal('window', page);
	vi.stubGlobal('location', page.location);
	vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
	vi.stubGlobal('WebSocket', FakeSocket);
	vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, statusText: '', headers: new Headers() })));
	client = await import('../src/client.js');
	attempts = () => sockets.length;
});

afterEach(() => {
	try { client.connect().close(); } catch { /* never connected */ }
	delete globalThis.__wsEarly;
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(5);

describe('a socket opened by the HTML', () => {
	it('is the connection of the client, with everything that has already arrived', async () => {
		readHtml();
		expect(attempts()).toBe(1);
		expect(sockets[0].url).toBe('wss://app.test/ws');
		expect(sockets[0].binaryType).toBe('arraybuffer');
		sockets[0].open();
		sockets[0].event('news', 'before the client');
		const seen = [];
		const status = [];
		client.status.subscribe((value) => status.push(value));
		client.on('other').subscribe(() => {});
		// A component further down subscribes in the same task.
		client.on('news').subscribe((event) => { if (event) seen.push(event.data); });
		await settle();
		sockets[0].event('news', 'after');
		await settle();
		expect(attempts()).toBe(1);
		expect(status.at(-1)).toBe('open');
		expect(seen).toEqual(['before the client', 'after']);
		const types = sockets[0].sent.map((frame) => frame.type);
		expect(types.filter((type) => type === 'hello')).toHaveLength(1);
		expect(types[0]).toBe('hello');
		expect(types.some((type) => type.startsWith('subscribe'))).toBe(true);
		expect(page.__wsEarly).toBeFalsy();
	});

	it('keeps the order of an event that arrives while the client takes it', async () => {
		readHtml();
		sockets[0].open();
		sockets[0].event('news', 1);
		const seen = [];
		client.on('news').subscribe((event) => { if (event) seen.push(event.data); });
		sockets[0].event('news', 2);
		await settle();
		sockets[0].event('news', 3);
		await settle();
		expect(seen).toEqual([1, 2, 3]);
	});

	it('may still be connecting when the client takes it', async () => {
		readHtml();
		let status;
		client.status.subscribe((value) => { status = value; });
		client.on('news').subscribe(() => {});
		await settle();
		expect(status).toBe('connecting');
		sockets[0].open();
		await settle();
		expect(status).toBe('open');
		expect(attempts()).toBe(1);
	});

	it('is not taken a second time after the connection was lost', async () => {
		readHtml();
		sockets[0].open();
		client.connect({ reconnectInterval: 1000 }).on('news').subscribe(() => {});
		await settle();
		sockets[0].end(1006);
		await vi.advanceTimersByTimeAsync(3000);
		expect(attempts()).toBe(2);
		sockets[1].open();
		await settle();
		expect(sockets[1].sent[0].type).toBe('hello');
	});

	it('counts as the first attempt when the server refused it', async () => {
		async function secondAttempt(early) {
			vi.resetModules();
			sockets.length = 0;
			const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/client-runtime.js');
			setRuntimeEnv({ rng: { float: () => 0.5, u32: () => 1 } });
			const fresh = await import('../src/client.js');
			if (early) {
				readHtml();
				sockets[0].emit('error');
				sockets[0].end(1006);
			}
			const connection = fresh.connect({ reconnectInterval: 2000 });
			connection.on('news').subscribe(() => {});
			let failure;
			connection.failure.subscribe((value) => { failure = value; });
			await vi.advanceTimersByTimeAsync(0);
			if (!early) {
				sockets[0].emit('error');
				sockets[0].end(1006);
			}
			const started = Date.now();
			while (attempts() < 2 && Date.now() - started < 60_000) await vi.advanceTimersByTimeAsync(10);
			const result = { waited: Date.now() - started, count: attempts(), failure };
			connection.close();
			resetRuntimeEnv();
			return result;
		}
		const own = await secondAttempt(false);
		const early = await secondAttempt(true);
		expect(own.waited).toBeGreaterThan(500);
		expect(own.count).toBe(2);
		expect(own.failure).toMatchObject({ kind: 'ws-close', code: 1006 });
		expect(early).toEqual(own);
	});

	it.each([[4401, 'TERMINAL'], [1008, 'TERMINAL']])('ends the client when the server closed it with %i', async (code, kind) => {
		readHtml();
		sockets[0].open();
		sockets[0].end(code);
		let failure;
		let status;
		client.failure.subscribe((value) => { failure = value; });
		client.status.subscribe((value) => { status = value; });
		client.on('news').subscribe(() => {});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(attempts()).toBe(1);
		expect(status).toBe('failed');
		expect(failure).toMatchObject({ kind: 'ws-close', class: kind, code });
	});

	it.each([
		['another url', { url: 'wss://other.test/ws' }, 'wss://other.test/ws'],
		['another path', { path: '/live' }, 'wss://app.test/live'],
		['a request before the upgrade', { auth: true }, 'wss://app.test/ws'],
		['a url from a function', { resolveUrl: () => 'wss://app.test/ws?token=1' }, 'wss://app.test/ws?token=1']
	])('is closed when the client connects with %s', async (_name, options, url) => {
		readHtml();
		sockets[0].open();
		client.connect(options).on('news').subscribe(() => {});
		expect(sockets[0].readyState).toBe(2);
		await settle();
		expect(sockets.map((sock) => sock.url)).toEqual(['wss://app.test/ws', url]);
		expect(sockets[0].sent).toEqual([]);
		sockets[1].open();
		await settle();
		expect(sockets[1].sent[0].type).toBe('hello');
		if (options.auth) expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('is closed when the client closes before it has taken it', async () => {
		readHtml();
		sockets[0].open();
		client.connect().close();
		await settle();
		expect(attempts()).toBe(1);
		expect(sockets[0].readyState).toBe(2);
		expect(sockets[0].sent).toEqual([]);
	});

	it('closes after ten seconds when no client has started', async () => {
		readHtml();
		sockets[0].open();
		await vi.advanceTimersByTimeAsync(9_900);
		expect(sockets[0].readyState).toBe(1);
		await vi.advanceTimersByTimeAsync(200);
		expect(sockets[0].readyState).toBe(2);
		// A client that starts after that opens its own.
		client.on('news').subscribe(() => {});
		await settle();
		expect(attempts()).toBe(2);
	});

	it('closes when the page is left before the client has started, and the restored page opens a new one', async () => {
		readHtml();
		sockets[0].open();
		page.dispatchEvent(new Event('pagehide'));
		expect(sockets[0].readyState).toBe(2);
		client.on('news').subscribe(() => {});
		await settle();
		expect(attempts()).toBe(2);
	});

	it('leaves the page to the client when the browser throws on the socket', async () => {
		vi.stubGlobal('WebSocket', class { constructor() { throw new Error('SecurityError'); } });
		new Function('window', 'location', 'WebSocket', earlyScript('/ws'))(page, page.location, WebSocket);
		expect(page.__wsEarly).toBeUndefined();
	});

	it('stays open past ten seconds once the client has it', async () => {
		readHtml();
		sockets[0].open();
		client.on('news').subscribe(() => {});
		await vi.advanceTimersByTimeAsync(20_000);
		expect(sockets[0].readyState).toBe(1);
		expect(attempts()).toBe(1);
	});
});
