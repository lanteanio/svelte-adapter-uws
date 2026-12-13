// Client-side tests for reportViewport() in the cursor plugin: it sends a
// rAF-coalesced { type: 'cursor-viewport', topic, rect } frame, resolving the
// rect from a scroll-container element, an explicit rect, or a getter.

import { describe, it, expect, beforeEach } from 'vitest';

class MockWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor(url) {
		this.url = url;
		this.readyState = MockWebSocket.CONNECTING;
		this._sent = [];
		this.binaryType = 'blob';
		MockWebSocket._last = this;
		queueMicrotask(() => {
			if (this.readyState === MockWebSocket.CONNECTING) {
				this.readyState = MockWebSocket.OPEN;
				this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
			}
		});
	}
	send(data) { this._sent.push(data); }
	close(code = 1000, reason = '') {
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.({ code, reason });
	}
}

globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
globalThis.window = /** @type {any} */ ({ location: { protocol: 'http:', host: 'localhost:5173' } });
// Deterministic rAF so the coalesced flush fires on the next macrotask.
globalThis.requestAnimationFrame = /** @type {any} */ ((cb) => setTimeout(cb, 0));

const clientModule = await import('../src/client.js');
const cursorClient = await import('../src/plugins/cursor/client.js');

const flush = () => new Promise((r) => setTimeout(r, 5));
function viewportFrames(mock, from) {
	return mock._sent
		.slice(from)
		.filter((s) => typeof s === 'string')
		.map((s) => JSON.parse(s))
		.filter((m) => m.type === 'cursor-viewport');
}

describe('cursor client reportViewport', () => {
	beforeEach(() => {
		try { clientModule.connect().close(); } catch { /* none */ }
		MockWebSocket._last = null;
	});

	it('sends a cursor-viewport frame from an explicit rect', async () => {
		const conn = clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		cursorClient.reportViewport('board', { x: 10, y: 20, w: 640, h: 480, zoom: 1 });
		await flush();

		const frames = viewportFrames(mock, before);
		expect(frames).toHaveLength(1);
		expect(frames[0]).toEqual({ type: 'cursor-viewport', topic: 'board', rect: { x: 10, y: 20, w: 640, h: 480, zoom: 1 } });
	});

	it('computes the rect from a scroll-container-like element (scroll + client size)', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		const el = { scrollLeft: 100, scrollTop: 50, clientWidth: 800, clientHeight: 600 };
		cursorClient.reportViewport('board', el);
		await flush();

		expect(viewportFrames(mock, before)[0].rect).toEqual({ x: 100, y: 50, w: 800, h: 600, zoom: 1 });
	});

	it('resolves a getter source', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		cursorClient.reportViewport('board', () => ({ x: 5, y: 6, w: 7, h: 8 }));
		await flush();

		expect(viewportFrames(mock, before)[0].rect).toEqual({ x: 5, y: 6, w: 7, h: 8, zoom: 1 });
	});

	it('coalesces multiple reports within a frame to the latest', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		cursorClient.reportViewport('board', { x: 1, y: 1, w: 10, h: 10 });
		cursorClient.reportViewport('board', { x: 2, y: 2, w: 20, h: 20 });
		await flush();

		const frames = viewportFrames(mock, before);
		expect(frames).toHaveLength(1);
		expect(frames[0].rect).toEqual({ x: 2, y: 2, w: 20, h: 20, zoom: 1 });
	});

	it('drops an unresolvable source silently (no frame)', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		cursorClient.reportViewport('board', { x: 1 }); // missing y/w/h
		cursorClient.reportViewport('board', null);
		await flush();

		expect(viewportFrames(mock, before)).toHaveLength(0);
	});

	it('drops a degenerate zero-size element or rect (no frame)', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		// Unmounted / collapsed element reports 0x0.
		cursorClient.reportViewport('board', { scrollLeft: 0, scrollTop: 0, clientWidth: 0, clientHeight: 0 });
		// Explicit zero-width / zero-zoom rects.
		cursorClient.reportViewport('board', { x: 0, y: 0, w: 0, h: 100 });
		cursorClient.reportViewport('board', { x: 0, y: 0, w: 100, h: 100, zoom: 0 });
		await flush();

		expect(viewportFrames(mock, before)).toHaveLength(0);
	});

	it('cursor(topic, { viewport }) auto-reports on change only, and stops on teardown', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		let rect = { x: 0, y: 0, w: 100, h: 100, zoom: 1 };
		const unsub = cursorClient.cursor('autoboard', { viewport: () => rect }).subscribe(() => {});
		await flush();

		// First resolved rect is reported.
		let frames = viewportFrames(mock, before).filter((f) => f.topic === 'autoboard');
		expect(frames).toHaveLength(1);
		expect(frames[0].rect).toEqual({ x: 0, y: 0, w: 100, h: 100, zoom: 1 });

		// Unchanged rect across frames -> no redundant send.
		let mid = mock._sent.length;
		await flush();
		expect(viewportFrames(mock, mid).filter((f) => f.topic === 'autoboard')).toHaveLength(0);

		// Changed rect -> exactly one new frame.
		rect = { x: 40, y: 50, w: 100, h: 100, zoom: 1 };
		await flush();
		frames = viewportFrames(mock, mid).filter((f) => f.topic === 'autoboard');
		expect(frames).toHaveLength(1);
		expect(frames[0].rect).toEqual({ x: 40, y: 50, w: 100, h: 100, zoom: 1 });

		// Teardown stops the poll.
		unsub();
		const end = mock._sent.length;
		rect = { x: 900, y: 900, w: 100, h: 100, zoom: 1 };
		await flush();
		expect(viewportFrames(mock, end).filter((f) => f.topic === 'autoboard')).toHaveLength(0);
	});

	it('cursor(topic, { viewport: () => el }) waits for a late-bound element', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		let el = null; // not yet bound (Svelte binds after mount)
		const unsub = cursorClient.cursor('lateboard', { viewport: () => el }).subscribe(() => {});
		await flush();
		expect(viewportFrames(mock, before).filter((f) => f.topic === 'lateboard')).toHaveLength(0);

		// Element binds later -> the running poll reports it without re-wiring.
		el = { scrollLeft: 10, scrollTop: 20, clientWidth: 800, clientHeight: 600 };
		await flush();
		const frames = viewportFrames(mock, before).filter((f) => f.topic === 'lateboard');
		expect(frames).toHaveLength(1);
		expect(frames[0].rect).toEqual({ x: 10, y: 20, w: 800, h: 600, zoom: 1 });

		unsub();
	});

	it('resends an unchanged auto-polled viewport once when snapshot catalog arrives', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;
		const before = mock._sent.length;

		const rect = { x: 12, y: 34, w: 500, h: 400, zoom: 1 };
		const unsub = cursorClient.cursor('slowboard', { viewport: () => rect }).subscribe(() => {});
		await flush();

		// Early rAF sent the viewport before the server finished subscribe.
		expect(viewportFrames(mock, before).filter((f) => f.topic === 'slowboard')).toHaveLength(1);

		// Snapshot catalog arrives after server tap install -> resends once.
		const afterInitial = mock._sent.length;
		mock.onmessage?.({ data: JSON.stringify({ topic: '__cursor:slowboard', event: 'catalog', data: [] }) });
		const onCatalog = viewportFrames(mock, afterInitial).filter((f) => f.topic === 'slowboard');
		expect(onCatalog).toHaveLength(1);
		expect(onCatalog[0].rect).toEqual(rect);

		// Subsequent rAF ticks do not resend the unchanged rect.
		const afterCatalog = mock._sent.length;
		await flush();
		await flush();
		expect(viewportFrames(mock, afterCatalog).filter((f) => f.topic === 'slowboard')).toHaveLength(0);

		unsub();
	});

	it('resends a standalone reportViewport rect when snapshot catalog arrives and forgets it on unsubscribe', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;

		const rect = { x: 5, y: 15, w: 300, h: 200, zoom: 2 };
		const unsub = cursorClient.cursor('manualboard').subscribe(() => {});
		cursorClient.reportViewport('manualboard', rect);
		await flush();

		const afterInitial = mock._sent.length;
		mock.onmessage?.({ data: JSON.stringify({ topic: '__cursor:manualboard', event: 'catalog', data: [] }) });
		const onCatalog = viewportFrames(mock, afterInitial).filter((f) => f.topic === 'manualboard');
		expect(onCatalog).toHaveLength(1);
		expect(onCatalog[0].rect).toEqual(rect);

		// Unsubscribing clears the remembered standalone viewport for this topic.
		unsub();
		const unsub2 = cursorClient.cursor('manualboard').subscribe(() => {});
		const afterResub = mock._sent.length;
		mock.onmessage?.({ data: JSON.stringify({ topic: '__cursor:manualboard', event: 'catalog', data: [] }) });
		expect(viewportFrames(mock, afterResub).filter((f) => f.topic === 'manualboard')).toHaveLength(0);
		unsub2();
	});

	it('cancels a pending reportViewport frame on last-store unsubscribe so it cannot resurrect', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;

		const rect = { x: 7, y: 9, w: 200, h: 150, zoom: 1 };
		const unsub = cursorClient.cursor('unmountboard').subscribe(() => {});
		const before = mock._sent.length;
		cursorClient.reportViewport('unmountboard', rect);
		// Unsubscribe before the rAF callback flushes the queued viewport.
		unsub();
		await flush();
		expect(viewportFrames(mock, before).filter((f) => f.topic === 'unmountboard')).toHaveLength(0);

		// A fresh subscriber on the same topic must not receive the dropped rect on catalog.
		const unsub2 = cursorClient.cursor('unmountboard').subscribe(() => {});
		const afterResub = mock._sent.length;
		mock.onmessage?.({ data: JSON.stringify({ topic: '__cursor:unmountboard', event: 'catalog', data: [] }) });
		expect(viewportFrames(mock, afterResub).filter((f) => f.topic === 'unmountboard')).toHaveLength(0);
		unsub2();
	});

	it('drops a pending reportViewport frame when the connection is closed and replaced before rAF fires', async () => {
		const conn1 = clientModule.connect({ path: '/ws' });
		await flush();

		const rect = { x: 30, y: 40, w: 400, h: 300, zoom: 1 };
		cursorClient.reportViewport('swapboard', rect);
		// Close conn1 and open a replacement connection before the queued rAF runs.
		conn1.close();
		const conn2 = clientModule.connect({ path: '/ws' });
		await flush();
		const mock2 = MockWebSocket._last;
		expect(viewportFrames(mock2, 0).filter((f) => f.topic === 'swapboard')).toHaveLength(0);

		// Receiving catalog on conn2 must not replay conn1's viewport either.
		const unsub = cursorClient.cursor('swapboard').subscribe(() => {});
		const afterSub = mock2._sent.length;
		mock2.onmessage?.({ data: JSON.stringify({ topic: '__cursor:swapboard', event: 'catalog', data: [] }) });
		expect(viewportFrames(mock2, afterSub).filter((f) => f.topic === 'swapboard')).toHaveLength(0);
		unsub();
		conn2.close();
	});
});
