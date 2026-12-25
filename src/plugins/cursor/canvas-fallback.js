import { monotonicNow, setIntervalTimer, clearIntervalTimer } from '../../client-runtime.js';
import { nameFields, readGlide } from '../smooth/glide.js';
import { createSmoother, SAMPLE_EMPTY } from '../smooth/interpolate.js';
import { resolveViewportRect, watchViewport } from './cursor-store.js';
import { selectRenderer, hashColor } from './render/index.js';

/** Start the main-thread paint and feed loops after the fallback module arrives. */
export function startCanvasFallback(fb, { canvas, gpu, gpuThreshold, smooth, hideSelf, feedStore, feedRate, project, readViewport, readSelf }, bufferedEvents) {
	const glide = project ? readGlide({ z: 'linear', yaw: 'radians', pitch: 'radians' }) : null;
	const smoother = smooth ? createSmoother({ ...smooth, glide }) : null;
	fb.smoother = smoother;
	if (smoother) {
		for (const { event, receivedAt } of bufferedEvents) smoother.ingest(event, receivedAt);
	}
	const fbSample = { x: 0, y: 0, g: glide && new Float64Array(glide.names.length) };
	let fbCompactCountdown = 512;
	/** The gliding position that `project` gets, one object for all cursors. */
	const drawn = { x: 0, y: 0 };
	// One failing cursor must not end the paint loop, nor fill the console.
	let projectFailed = false;
	function placeOf(position, key) {
		try {
			const place = project(position, key);
			return place && Number.isFinite(place.x) && Number.isFinite(place.y) ? place : null;
		} catch (error) {
			if (!projectFailed) console.error('[svelte-adapter-uws] cursor: project threw, the cursor is not drawn', error);
			projectFailed = true;
			return null;
		}
	}

	const visible = [];
	const endFrames = watchViewport(() => readViewport() ?? canvas, (rect) => {
		const zoom = rect.zoom || 1;
		// dpr is read every frame: monitor moves and browser zoom change it
		// mid-session, and the signature catches the change like any other
		// viewport delta.
		const dpr = window.devicePixelRatio || 1;
		const sig = rect.x + ',' + rect.y + ',' + rect.w + ',' + rect.h + ',' + zoom + ',' + dpr;
		if (sig !== fb.rectSig) { fb.rectSig = sig; fb.dirty = true; }
		// Same widened gate as the worker loop: keep painting while any
		// ring holds un-played motion, close again once everything settles.
		const sampleMotion = smoother !== null && !fb.reducedMotion;
		// The camera of a scene moves without a word to this loop.
		if (!project && !fb.dirty && !(sampleMotion && smoother.motionPending)) return;
		fb.dirty = false;
		fb.renderer = selectRenderer(canvas, { gpu, gpuThreshold, devicePixelRatio: dpr, lastCount: fb.lastCount }, fb.renderer);
		fb.renderer.resize(rect.w * zoom, rect.h * zoom, dpr);
		visible.length = 0;
		const renderTime = sampleMotion ? smoother.beginFrame(monotonicNow()) : 0;
		const pad = 8 / zoom;
		const minX = rect.x - pad, maxX = rect.x + rect.w + pad;
		const minY = rect.y - pad, maxY = rect.y + rect.h + pad;
		const selfKey = readSelf();
		for (const [key, entry] of fb.merged) {
			// Same exclusion the worker applies in its visible-set build: the
			// viewer's own cursor is filtered out of render and feed alike.
			if (hideSelf && key === selfKey) continue;
			if (fb.hidden.has(key)) continue;
			const data = entry.data;
			if (data === null || typeof data !== 'object') continue;
			let x = data.x, y = data.y;
			if (typeof x !== 'number' || typeof y !== 'number') continue;
			const sampled = sampleMotion && smoother.sampleInto(key, renderTime, fbSample) !== SAMPLE_EMPTY;
			if (sampled) {
				x = fbSample.x;
				y = fbSample.y;
			}
			if (project) {
				let position = data;
				if (sampled) {
					drawn.x = x;
					drawn.y = y;
					position = nameFields(glide.names, fbSample.g, data, drawn);
				}
				const place = placeOf(position, key);
				if (place === null) continue;
				x = place.x;
				y = place.y;
			}
			if (x < minX || x > maxX || y < minY || y > maxY) continue;
			const override = fb.colors.get(key);
			visible.push({
				x: (x - rect.x) * zoom,
				y: (y - rect.y) * zoom,
				colorRGBA: override === undefined ? hashColor(key) : override,
				hidden: false
			});
		}
		fb.lastCount = visible.length;
		fb.renderer.render(visible, visible.length);
		// Expiry sweeps keys out of the merged Map without a remove event;
		// drop their sample history at a low cadence rather than per frame.
		if (smoother !== null && --fbCompactCountdown <= 0) {
			fbCompactCountdown = 512;
			smoother.compact(fb.merged);
		}
	});

	let stopped = false;
	if (feedStore && feedRate > 0) {
		fb.feedTimer = setIntervalTimer(() => {
			const rect = resolveViewportRect(readViewport() ?? canvas);
			// The app's getter can take the canvas down.
			if (stopped) return;
			const map = new Map();
			if (rect) {
				const zoom = rect.zoom || 1;
				const pad = 8 / zoom;
				const selfKey = readSelf();
				for (const [key, entry] of fb.merged) {
					if (hideSelf && key === selfKey) continue;
					if (fb.hidden.has(key)) continue;
					const data = entry.data;
					if (!data || typeof data.x !== 'number' || typeof data.y !== 'number') continue;
					// `project` belongs to the paint, where an app may place its own
					// objects. The list of a scene has everybody, seen or not.
					if (!project) {
						if (data.x < rect.x - pad || data.x > rect.x + rect.w + pad) continue;
						if (data.y < rect.y - pad || data.y > rect.y + rect.h + pad) continue;
					}
					const override = fb.colors.get(key);
					map.set(key, {
						user: entry.user,
						data: project ? data : { x: data.x, y: data.y },
						colorRGBA: override === undefined ? hashColor(key) : override
					});
				}
			}
			feedStore.set(map);
		}, 1000 / feedRate);
	}

	return () => {
		stopped = true;
		smoother?.reset();
		endFrames();
		if (fb.feedTimer !== null) clearIntervalTimer(fb.feedTimer);
		fb.renderer?.dispose();
		fb.renderer = null;
		fb.smoother = null;
	};
}
