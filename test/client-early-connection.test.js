// A page can open the shared socket while its HTML is read. The script of the
// page runs here as it is written into the HTML, then the client takes the
// socket over, or closes it and opens its own.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { earlyScript } from '../src/early-connection.js';

const KEY = Symbol.for('svelte-adapter-uws.early');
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
	emit(type, event = {}) { this['on' + type]?.({ type, timeStamp: performance.now(), ...event }); }
	open() { this.readyState = 1; this.emit('open'); this.emit('message', { data: WELCOME }); }
	hear(frame) { this.emit('message', { data: JSON.stringify(frame) }); }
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
	Object.defineProperty(globalThis, KEY, {
		configurable: true, get: () => page[KEY], set: (value) => { page[KEY] = value; }
	});
	vi.stubGlobal('window', page);
	vi.stubGlobal('location', page.location);
	vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
	vi.stubGlobal('WebSocket', FakeSocket);
	vi.stubGlobal('sessionStorage', {});
	vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, statusText: '', headers: new Headers() })));
	client = await import('../src/client.js');
	attempts = () => sockets.length;
});

afterEach(() => {
	try { client.connect().close(); } catch { /* never connected */ }
	delete globalThis[KEY];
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
		expect(page[KEY]).toBeFalsy();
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

	/** The handshake of the early socket takes 120 ms. */
	async function handshake() {
		readHtml();
		await vi.advanceTimersByTimeAsync(120);
		sockets[0].open();
	}
	/** @param {string} topic what a page shows of it */
	function show(topic) {
		const seen = [];
		client.on(topic).subscribe((event) => { if (event) seen.push(event.data); });
		return seen;
	}

	it('keeps what the server said for a page that listens as late as the handshake would have allowed', async () => {
		await handshake();
		sockets[0].event('news', 'from open');
		// src/hooks.client.js connects before SvelteKit has started the page.
		client.connect();
		await vi.advanceTimersByTimeAsync(40);
		sockets[0].event('news', 'next');
		await vi.advanceTimersByTimeAsync(40);
		const news = show('news');
		sockets[0].event('news', 'last');
		await vi.advanceTimersByTimeAsync(60);
		expect(news).toEqual(['from open', 'next', 'last']);
		sockets[0].event('news', 'live');
		expect(news.at(-1)).toBe('live');
		expect(attempts()).toBe(1);
	});

	it('keeps it as well when the client takes the socket before the handshake is over', async () => {
		readHtml();
		await vi.advanceTimersByTimeAsync(60);
		client.connect();
		await vi.advanceTimersByTimeAsync(60);
		sockets[0].open();
		sockets[0].event('news', 'from open');
		await vi.advanceTimersByTimeAsync(40);
		const news = show('news');
		await vi.advanceTimersByTimeAsync(40);
		expect(news).toEqual(['from open']);
	});

	it('keeps the first message of a server that sends no welcome', async () => {
		readHtml();
		await vi.advanceTimersByTimeAsync(120);
		sockets[0].readyState = 1;
		sockets[0].emit('open');
		sockets[0].event('news', 'from open');
		client.connect();
		await vi.advanceTimersByTimeAsync(60);
		const news = show('news');
		await vi.advanceTimersByTimeAsync(80);
		expect(news).toEqual(['from open']);
	});

	it('makes a topic with a listener wait for nothing', async () => {
		await handshake();
		sockets[0].event('other', 'nobody listens');
		const news = show('news');
		await settle();
		sockets[0].event('news', 'answer');
		sockets[0].hear({ type: 'batch', events: [{ topic: 'news', event: 'x', data: 'batched' }] });
		expect(news).toEqual(['answer', 'batched']);
	});

	it('keeps a batch that nobody listens to, and a request of the server', async () => {
		await handshake();
		sockets[0].hear({ type: 'batch', events: [{ topic: 'news', event: 'x', data: 1 }, { topic: 'news', event: 'x', data: 2 }] });
		sockets[0].hear({ type: 'request', ref: 7, event: 'who', data: null });
		client.connect();
		await vi.advanceTimersByTimeAsync(40);
		const news = show('news');
		const asked = [];
		client.onRequest((event) => { asked.push(event); return 'me'; });
		await vi.advanceTimersByTimeAsync(100);
		expect(news).toEqual([1, 2]);
		expect(asked).toEqual(['who']);
		expect(sockets[0].sent).toContainEqual({ type: 'reply', ref: 7, data: 'me' });
	});

	it('drops what waits for a topic of the server when a framework starts to listen, and for no other', async () => {
		const { withManagedTopics } = await import('../src/client-managed-topics.js');
		await handshake();
		const connection = withManagedTopics(client.connect());
		await settle();
		sockets[0].event('rows', 1);
		sockets[0].event('news', 'from open');
		sockets[0].hear({ type: 'batch', events: [{ topic: 'rows', event: 'x', data: 2 }, { topic: 'news', event: 'x', data: 'next' }] });
		await vi.advanceTimersByTimeAsync(40);
		// The answer of the server holds the rows up to 2.
		const rows = ['state to 2'];
		connection.onManaged('rows').subscribe((event) => { if (event) rows.push(event.data); });
		const news = show('news');
		sockets[0].event('rows', 3);
		expect(rows).toEqual(['state to 2', 3]);
		await vi.advanceTimersByTimeAsync(100);
		sockets[0].event('rows', 4);
		expect(rows).toEqual(['state to 2', 3, 4]);
		expect(news).toEqual(['from open', 'next']);
	});

	it('lets go of what it kept when the client is closed', async () => {
		await handshake();
		sockets[0].event('news', 'from open');
		const connection = client.connect();
		await settle();
		const news = show('news');
		connection.close();
		await vi.advanceTimersByTimeAsync(500);
		expect(news).toEqual([]);
	});

	// The server speaks first and closes: to a client that answers it may be
	// different, and only what it does to that one is final.
	it.each([4401, 4403, 1008, 1000, 1006, 1011])('closed with %i before the client was there: shows the message and connects', async (code) => {
		await handshake();
		sockets[0].event('session', 'over');
		sockets[0].end(code);
		const session = show('session');
		let status;
		client.status.subscribe((value) => { status = value; });
		await settle();
		expect(session).toEqual(['over']);
		expect(status).toBe('connecting');
		expect(attempts()).toBe(2);
		sockets[1].open();
		await settle();
		expect(status).toBe('open');
		await vi.advanceTimersByTimeAsync(60_000);
		expect(attempts()).toBe(2);
	});

	it.each([['before', true], ['after', false]])('connects as well when Firefox reports only the close, %s the client took it', async (_name, closed) => {
		readHtml();
		await vi.advanceTimersByTimeAsync(120);
		if (closed) sockets[0].end(4401);
		show('session');
		await settle();
		if (!closed) sockets[0].end(4401);
		await settle();
		expect(attempts()).toBe(2);
		sockets[1].open();
		sockets[1].end(4401);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(attempts()).toBe(2);
	});

	it.each([4401, 4403, 1008])('ends with %i when the server says it again', async (code) => {
		await handshake();
		sockets[0].end(code);
		const session = show('session');
		let failure;
		let status;
		client.failure.subscribe((value) => { failure = value; });
		client.status.subscribe((value) => { status = value; });
		await settle();
		sockets[1].open();
		sockets[1].event('session', 'over');
		sockets[1].end(code);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(session).toEqual(['over']);
		expect(attempts()).toBe(2);
		expect(status).toBe('failed');
		expect(failure).toMatchObject({ kind: 'ws-close', class: 'TERMINAL', code });
	});

	it.each([
		['1013', 1013, null],
		['4429', 4429, null],
		['a notice to come back later', 1001, { type: 'reconnect', afterMs: 2000, windowMs: 1000 }]
	])('waits as after an attempt of its own when the server closed it with %s', async (_name, code, notice) => {
		await handshake();
		sockets[0].event('session', 'full');
		if (notice) sockets[0].hear(notice);
		sockets[0].end(code);
		const session = show('session');
		await vi.advanceTimersByTimeAsync(900);
		expect(session).toEqual(['full']);
		expect(attempts()).toBe(1);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(attempts()).toBeGreaterThan(1);
	});

	it.each([4401, 1008, 1000])('connects again when a close with %i crosses its first words', async (code) => {
		await handshake();
		show('news');
		await settle();
		expect(sockets[0].sent[0].type).toBe('hello');
		sockets[0].end(code);
		await settle();
		expect(attempts()).toBe(2);
		sockets[1].open();
		sockets[1].end(4401);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(attempts()).toBe(2);
	});

	it.each([4401, 1008])('ends with %i once the server has answered it', async (code) => {
		await handshake();
		show('news');
		await settle();
		sockets[0].hear({ type: 'hello-ok', liveness: true });
		sockets[0].end(code);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(attempts()).toBe(1);
	});

	it('is not an element of the page', async () => {
		// An id is a property of the window, here with each name the client could read.
		for (const name of ['__wsEarly', 'svelte-adapter-uws.early']) vi.stubGlobal(name, { tagName: 'A' });
		page[KEY] = { tagName: 'A' };
		show('news');
		await settle();
		expect(attempts()).toBe(1);
		sockets[0].open();
		await settle();
		expect(sockets[0].sent[0].type).toBe('hello');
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

	it('is not opened again in a tab whose client could not use it', async () => {
		const notes = {};
		vi.stubGlobal('sessionStorage', Object.defineProperty(notes, 'setItem', { value: (key, value) => { notes[key] = value; } }));
		readHtml();
		client.connect({ url: 'wss://other.test/ws' });
		expect(attempts()).toBe(2);
		readHtml();
		expect(attempts()).toBe(2);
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
		expect(page[KEY]).toBeUndefined();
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
