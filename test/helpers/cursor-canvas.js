import { attachCursorWorker } from '../../src/plugins/cursor/cursor-worker.js';

const surface = () => ({ width: 0, height: 0, getContext: type => type === '2d' ? {
	clearRect() {}, beginPath() {}, arc() {}, fill() {}, drawImage() {}
} : null });

/** A canvas element whose surface goes to a worker. */
export const createCanvas = () => ({
	clientWidth: 300, clientHeight: 150, scrollLeft: 0, scrollTop: 0,
	transferControlToOffscreen: () => surface(), getContext: () => null
});

/** A `Worker` that runs the real cursor worker runtime in this thread. @param {any[]} workers collects the instances */
export const createWorkerClass = workers => class {
	constructor() {
		this.port = { onmessage: null, postMessage: data => queueMicrotask(() => this.onmessage?.({ data })) };
		this.runtime = attachCursorWorker(this.port);
		workers.push(this);
		this.port.postMessage({ type: 'ready' });
	}
	postMessage(data) { queueMicrotask(() => this.port.onmessage({ data })); }
	terminate() { this.runtime.handleMessage({ type: 'destroy' }); }
};
