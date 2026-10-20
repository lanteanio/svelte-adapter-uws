import { beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';

// The request body bridge of the built runtime, driven with a recording
// stand-in for the uWS response: orderings no wire exchange produces on
// purpose - a second answer while one is held, an answer asked again after
// the write it decided failed, a refusal after the answer - each of which
// would write twice into one response, or keep a connection whose rest
// nobody reads.
const out = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('bodybudget'));

function response() {
	const calls = [];
	return {
		calls,
		data: null,
		onData(handler) { this.data = handler; },
		pause() { calls.push('pause'); },
		resume() { calls.push('resume'); },
		close() { calls.push('close'); },
		cork(callback) { callback(); },
		writeStatus(status) { calls.push('status ' + status); return this; },
		writeHeader() { return this; },
		end(_body, close) { calls.push('end ' + close); }
	};
}
const bytes = n => new Uint8Array(n).buffer;
const turn = () => new Promise(resolve => setImmediate(resolve));

(hasUWS ? describe : describe.skip)('answering a request body', () => {
	let readBody;
	let answerBody;
	let runtime;
	beforeAll(async () => {
		expect(buildFixtureOnce('bodybudget')).toBe(true);
		({ readBody, answerBody } = await import(pathToFileURL(path.join(out, 'handler', 'ssr.js')).href));
		runtime = await import(pathToFileURL(path.join(out, 'runtime.js')).href);
	}, 400000);

	function bridge(contentLength = NaN) {
		const res = response();
		const state = { aborted: false, bodyReceived: false, body: null };
		const stream = readBody(res, 1024 * 1024, state, contentLength);
		return { res, state, stream };
	}

	it('never writes a second answer while one is held', async () => {
		const { res, state } = bridge();
		res.data(bytes(100), false);
		const held = answerBody(state, false);
		expect(held).toBeInstanceOf(Promise);
		expect(await answerBody(state)).toBe(null);
		res.data(bytes(0), true);
		expect(await held).toBe(false);
		expect(res.calls).not.toContain('close');
	});

	it('answers again with the decision it made, so a failed write cannot keep the connection', async () => {
		const unread = bridge();
		unread.res.data(bytes(100), false);
		expect(await answerBody(unread.state)).toBe(true);
		expect(await answerBody(unread.state)).toBe(true);
		const complete = bridge(3);
		complete.res.data(bytes(3), true);
		expect(answerBody(complete.state)).toBe(false);
		expect(answerBody(complete.state)).toBe(false);
	});

	it('leaves an answered response alone when the body then passes its budget', async () => {
		const { res, state } = bridge();
		res.data(bytes(100), false);
		expect(await answerBody(state)).toBe(true);
		const before = res.calls.length;
		res.data(bytes(2 * 1024 * 1024), false);
		expect(res.calls.slice(before)).toEqual([]);
		expect(state.aborted).toBe(false);
	});

	it('resumes and closes a held answer after its paused reader cancels', async () => {
		const { res, state, stream } = bridge();
		const reader = stream.getReader();
		res.data(bytes(128 * 1024), false);
		await turn();
		expect(res.calls).toEqual(['pause']);
		const held = answerBody(state);
		await reader.cancel();
		expect(await held).toBe(true);
		expect(res.calls).toEqual(['pause', 'resume']);
	});

	it.each([
		['a small declared body', 200, true],
		['an answer that cannot close', NaN, false]
	])('keeps waiting for %s after its held reader cancels', async (_case, length, canClose) => {
		const { res, state, stream } = bridge(length);
		const reader = stream.getReader();
		res.data(bytes(100), false);
		const held = answerBody(state, canClose);
		let decided = false;
		held.then(() => { decided = true; });
		await reader.cancel();
		await turn();
		expect(decided).toBe(false);
		res.data(bytes(100), true);
		expect(await held).toBe(false);
		expect(res.calls).toEqual([]);
	});

	it('keeps a cancelled held body that completes in the same read pass', async () => {
		const { res, state, stream } = bridge();
		const reader = stream.getReader();
		res.data(bytes(100), false);
		const held = answerBody(state);
		await reader.cancel();
		res.data(bytes(0), true);
		expect(await held).toBe(false);
		await turn();
		expect(res.calls).toEqual([]);
	});

	it('ends a held answer without writing it when the request is aborted', async () => {
		const { res, state } = bridge();
		res.data(bytes(100), false);
		const held = answerBody(state, false);
		state.body.fail();
		expect(await held).toBe(null);
		expect(await answerBody(state)).toBe(null);
		expect(res.calls).toEqual([]);
	});

	it('closes the connection of an answer that cannot close once its wait runs out, and only once', async () => {
		const held = new Set();
		runtime.setRuntimeEnv({ timers: {
			set: (callback, delay, ...args) => {
				if (delay !== 10000) return setTimeout(callback, delay, ...args);
				const timer = { fire: () => { held.delete(timer); callback(...args); } };
				held.add(timer);
				return timer;
			},
			clear: (timer) => { if (!held.delete(timer)) clearTimeout(timer); }
		} });
		try {
			const { res, state } = bridge();
			res.data(bytes(100), false);
			const answer = answerBody(state, false);
			await turn();
			expect(held.size).toBe(1);
			[...held][0].fire();
			expect(await answer).toBe(null);
			expect(res.calls.filter(call => call === 'close')).toEqual(['close']);
			// Whatever still arrives is counted against the budget and never
			// reaches the response.
			res.data(bytes(100), false);
			res.data(bytes(0), true);
			expect(res.calls.filter(call => call === 'close')).toEqual(['close']);
			expect(held.size).toBe(0);
		} finally { runtime.resetRuntimeEnv(); }
	});

	it('holds an answer for a reader that keeps taking chunks, and gives it up once a pause passes with none taken', async () => {
		const held = new Set();
		runtime.setRuntimeEnv({ timers: {
			set: (callback, delay, ...args) => {
				const timer = { delay, unrefs: 0, unref() { this.unrefs++; }, fire: () => { held.delete(timer); callback(...args); } };
				held.add(timer);
				return timer;
			},
			clear: (timer) => { held.delete(timer); }
		} });
		try {
			const { res, state, stream } = bridge();
			const reader = stream.getReader();
			res.data(bytes(64 * 1024), false);
			res.data(bytes(64 * 1024), false);
			await turn();
			// The queue is full: the socket is paused under a limit, which, like
			// every body timer, never holds the process open.
			expect(res.calls).toEqual(['pause']);
			expect([...held].map(timer => [timer.delay, timer.unrefs])).toEqual([[10000, 1]]);
			const answer = answerBody(state);
			let decided = null;
			answer.then(value => { decided = value; });
			// The reader takes a chunk: the limit runs out with progress made, so
			// the socket is read again and the answer still waits.
			await reader.read();
			[...held][0].fire();
			await turn();
			expect(decided).toBe(null);
			expect(res.calls).toEqual(['pause', 'resume']);
			const wait = [...held].find(timer => timer.delay === 10000);
			expect(wait?.unrefs).toBe(1);
			// The poll brings more, the queue is full again and the socket paused,
			// and this time the limit runs out with nothing taken.
			res.data(bytes(64 * 1024), false);
			await turn();
			await turn();
			expect(res.calls).toEqual(['pause', 'resume', 'pause']);
			// Paused again: the wait stops counting the client's pace, and only
			// the pause limit runs.
			expect(held.size).toBe(1);
			const limit = [...held][0];
			limit.fire();
			expect(await answer).toBe(true);
			expect(await reader.read().then(() => 'read', error => error.message)).toBe('Request body not read');
			expect(res.calls).toEqual(['pause', 'resume', 'pause', 'resume']);
		} finally { runtime.resetRuntimeEnv(); }
	});

	// A full queue asks for a pause once the read pass is over; an answer that
	// settles the body in between leaves nothing for the pause to hold, and a
	// socket paused then would wait for a rest it could never read.
	it('never pauses a body its answer settled while the pause was pending', async () => {
		const { res, state } = bridge();
		res.data(bytes(128 * 1024), false);
		const answer = answerBody(state, false);
		await turn();
		await turn();
		expect(res.calls).toEqual([]);
		res.data(bytes(0), true);
		expect(await answer).toBe(false);
	});

	// Starting a response can win the race with a pause already asked for by
	// the incoming body; that pause must leave native input running.
	it('keeps input running when a response starts before a pending pause', async () => {
		const { res, state, stream } = bridge();
		const reader = stream.getReader();
		try {
			res.data(bytes(64 * 1024), false);
			state.body.streamStarts();
			await turn();
			expect(res.calls).toEqual([]);
			expect((await reader.read()).value.byteLength).toBe(64 * 1024);
			res.data(bytes(0), true);
			expect((await reader.read()).done).toBe(true);
		} finally { await reader.cancel(); }
	});

	// Under a response already under way nothing can be paused, so a held end
	// fails a body whose queue is already full rather than wait on its reader.
	it('fails a body nobody reads on behind the end of a streamed response, and ends it once the rest arrived', async () => {
		const { res, state, stream } = bridge();
		const reader = stream.getReader();
		res.data(bytes(64 * 1024), false);
		res.data(bytes(64 * 1024), false);
		state.body.streamStarts();
		const end = answerBody(state, false);
		expect(await reader.closed.then(() => 'complete', error => error.message)).toBe('Request body not read');
		res.data(bytes(0), true);
		expect(await end).toBe(false);
		expect(res.calls).not.toContain('pause');
	});

	it('gives an answer that can close the connection with the close once its wait runs out', async () => {
		const held = new Set();
		runtime.setRuntimeEnv({ timers: {
			set: (callback, delay, ...args) => {
				if (delay !== 10000) return setTimeout(callback, delay, ...args);
				const timer = { fire: () => { held.delete(timer); callback(...args); } };
				held.add(timer);
				return timer;
			},
			clear: (timer) => { if (!held.delete(timer)) clearTimeout(timer); }
		} });
		try {
			// A small declared body nobody reads waits for its declared rest.
			const { res, state } = bridge(200);
			res.data(bytes(100), false);
			const answer = answerBody(state);
			await turn();
			expect(held.size).toBe(1);
			[...held][0].fire();
			expect(await answer).toBe(true);
			expect(res.calls).not.toContain('close');
		} finally { runtime.resetRuntimeEnv(); }
	});
});
