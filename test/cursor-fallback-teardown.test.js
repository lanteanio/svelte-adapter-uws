import { afterEach, expect, it, vi } from 'vitest';
import { startCanvasFallback } from '../src/plugins/cursor/canvas-fallback.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['before the frame', 'inside the viewport getter'])('stops main-thread cursor rendering when unmounted %s', timing => {
	const queue = [];
	vi.stubGlobal('requestAnimationFrame', cb => queue.push(cb));
	vi.stubGlobal('cancelAnimationFrame', undefined);
	const readViewport = vi.fn(() => {
		stop();
		return null;
	});
	const stop = startCanvasFallback({ feedTimer: null }, { readViewport }, []);
	expect(queue).toHaveLength(1);
	if (timing === 'before the frame') stop();
	queue.shift()();
	expect(readViewport).toHaveBeenCalledTimes(timing === 'before the frame' ? 0 : 1);
	expect(queue).toHaveLength(0);
});

it('schedules another frame after a viewport getter throws', () => {
	const queue = [];
	vi.stubGlobal('requestAnimationFrame', cb => queue.push(cb));
	const readViewport = vi.fn(() => null).mockImplementationOnce(() => { throw new Error('viewport'); });
	const stop = startCanvasFallback({ feedTimer: null }, { readViewport }, []);
	expect(() => queue.shift()()).toThrow('viewport');
	expect(queue).toHaveLength(1);
	queue.shift()();
	expect(readViewport).toHaveBeenCalledTimes(2);
	stop();
});

it('drops a feed tick when its viewport getter unmounts the canvas', () => {
	let tick;
	vi.stubGlobal('requestAnimationFrame', () => 1);
	vi.stubGlobal('setInterval', cb => { tick = cb; return 1; });
	vi.stubGlobal('clearInterval', vi.fn());
	const feedStore = { set: vi.fn() };
	const readViewport = vi.fn(() => { stop(); return null; });
	const stop = startCanvasFallback({ feedTimer: null }, { readViewport, feedStore, feedRate: 1 }, []);
	tick();
	expect(readViewport).toHaveBeenCalledOnce();
	expect(feedStore.set).not.toHaveBeenCalled();
	expect(clearInterval).toHaveBeenCalledOnce();
});
