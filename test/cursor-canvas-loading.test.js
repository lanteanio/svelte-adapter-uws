import { afterEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const loader = vi.hoisted(() => {
	let finish;
	const pending = new Promise((resolve) => { finish = resolve; });
	const stop = vi.fn();
	const started = [];
	return {
		pending, finish, stop, started,
		start: (state, _options, samples) => {
			started.push({ map: state.merged, samples: [...samples] });
			return stop;
		}
	};
});
vi.mock('../src/plugins/cursor/canvas-fallback.js', async () => {
	await loader.pending;
	return { startCanvasFallback: loader.start };
});

class CursorSocket {
	static last;
	readyState = 0;
	constructor() {
		CursorSocket.last = this;
		queueMicrotask(() => {
			this.readyState = 1;
			this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
		});
	}
	send() {}
	close(code = 1000) {
		this.readyState = 3;
		this.onclose?.({ code, reason: '' });
	}
	emit(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

let connection;
afterEach(() => {
	connection?.close();
	vi.unstubAllGlobals();
});

it('collects current cursor data during a deferred canvas import and discards an unmounted attempt', async () => {
	vi.stubGlobal('WebSocket', CursorSocket);
	vi.stubGlobal('window', { location: { protocol: 'http:', host: 'localhost:5173' } });
	const client = await import('../src/client.js');
	const canvas = await import('svelte-adapter-uws/plugins/cursor/client');
	const store = await import('svelte-adapter-uws/plugins/cursor/store');
	connection = client.connect();
	const name = 'lazy-canvas';
	expect(canvas.cursor(name)).toBe(store.cursor(name));
	expect(canvas.move).toBe(store.move);
	expect(canvas.reportViewport).toBe(store.reportViewport);

	const handle = canvas.cursor(name, { canvas: {}, rendering: 'main', smooth: true });
	const topic = '__cursor:' + name;
	function move(x) {
		CursorSocket.last.emit({ topic, event: 'catalog', data: [{ key: 'peer', user: {} }] });
		CursorSocket.last.emit({ topic, event: 'update', data: { key: 'peer', data: { x, y: 30 } } });
	}
	const unmount = handle.mount();
	await vi.waitFor(() => expect(CursorSocket.last.readyState).toBe(1));
	move(10);
	expect(get(handle.store).get('peer')?.data.x).toBe(10);
	expect(loader.started).toEqual([]);

	unmount();
	const unmountAgain = handle.mount();
	move(20);
	expect(get(handle.store).get('peer')?.data.x).toBe(20);
	loader.finish();

	await vi.waitFor(() => expect(loader.started).toHaveLength(1));
	expect(loader.started[0].map.get('peer').data.x).toBe(20);
	expect(loader.started[0].samples.filter(({ event }) => event.event === 'update')).toEqual([
		{ event: { topic, event: 'update', data: { key: 'peer', data: { x: 20, y: 30 } } }, receivedAt: expect.any(Number) }
	]);
	unmountAgain();
	handle.destroy();
	expect(loader.stop).toHaveBeenCalledOnce();
});
