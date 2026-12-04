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
		aborted: null,
		onData(handler) { this.data = handler; },
		onAborted(handler) { this.aborted = handler; },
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
const MiB = 1024 * 1024;
// DRAIN_ALLOWANCE in handler/http-helpers.js.
const DRAIN_ALLOWANCE = 8 * MiB;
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

	function bridge(contentLength = NaN, limit = MiB) {
		const res = response();
		const state = { aborted: false, bodyReceived: false, body: null };
		const stream = readBody(res, limit, state, contentLength);
		return { res, state, stream };
	}

	// Holds back the body timers of 10 s, the wait of a held answer among
	// them, for the case to fire.
	async function withHeldWaits(run) {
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
		try { await run(held); } finally { runtime.resetRuntimeEnv(); }
	}

	it.each([false, true])('records final-byte receipt when the unclaimed response-side queue overflows (final chunk %s)', async (finalChunk) => {
		const { res, state, stream } = bridge();
		state.body.streamStarts();
		res.data(bytes(64 * 1024 + 1), finalChunk);
		if (!finalChunk) {
			expect(state.bodyReceived).toBe(false);
			res.data(bytes(1), true);
		}
		expect(state.bodyReceived).toBe(true);
		await expect(stream.getReader().read()).rejects.toThrow('Request body not read');
	});

	it('fails an unclaimed full queue when the response starts before the body ends', async () => {
		const { res, state, stream } = bridge();
		res.data(bytes(64 * 1024), false);
		state.body.streamStarts();
		try {
			expect(state.bodyReceived).toBe(false);
			await expect(stream.getReader().read()).rejects.toThrow('Request body not read');
		} finally {
			res.data(bytes(0), true);
		}
		expect(state.bodyReceived).toBe(true);
	});

	it('preserves a completed unclaimed upload that fits exactly', async () => {
		const { res, state, stream } = bridge();
		state.body.streamStarts();
		res.data(bytes(64 * 1024), true);
		expect(state.bodyReceived).toBe(true);
		expect((await stream.getReader().read()).value).toHaveLength(64 * 1024);
	});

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
		await withHeldWaits(async (held) => {
			const unread = bridge();
			unread.res.data(bytes(100), false);
			const answer = answerBody(unread.state);
			await turn();
			[...held][0].fire();
			expect(await answer).toBe(true);
			expect(await answerBody(unread.state)).toBe(true);
		});
		const complete = bridge(3);
		complete.res.data(bytes(3), true);
		expect(answerBody(complete.state)).toBe(false);
		expect(answerBody(complete.state)).toBe(false);
	});

	it('leaves an answered response alone when the body then passes its budget', async () => {
		await withHeldWaits(async (held) => {
			const { res, state } = bridge();
			res.data(bytes(100), false);
			const answer = answerBody(state);
			await turn();
			[...held][0].fire();
			expect(await answer).toBe(true);
			const before = res.calls.length;
			res.data(bytes(2 * MiB), false);
			res.data(bytes(0), true);
			expect(res.calls.slice(before)).toEqual([]);
			expect(state.aborted).toBe(false);
		});
	});

	it('resumes a held answer after its paused reader cancels, and keeps it for the rest', async () => {
		const { res, state, stream } = bridge();
		const reader = stream.getReader();
		res.data(bytes(128 * 1024), false);
		await turn();
		expect(res.calls).toEqual(['pause']);
		const held = answerBody(state);
		let decided = false;
		held.then(() => { decided = true; });
		await reader.cancel();
		await turn();
		expect(decided).toBe(false);
		expect(res.calls).toEqual(['pause', 'resume']);
		res.data(bytes(0), true);
		expect(await held).toBe(false);
	});

	it.each([
		['a small declared body', 200, true],
		['a large declared body', 512 * 1024, true],
		['a body of undeclared length', NaN, true],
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

	it('holds an answer for a reader that keeps taking chunks, and fails the reader once a pause passes with none taken', async () => {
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
			// The reader has stopped: its read fails, and the answer waits for
			// the rest to be discarded, under a wait of its own.
			expect(await reader.read().then(() => 'read', error => error.message)).toBe('Request body not read');
			expect(res.calls).toEqual(['pause', 'resume', 'pause', 'resume']);
			await turn();
			expect(decided).toBe(null);
			expect([...held].map(timer => timer.delay)).toEqual([10000]);
			res.data(bytes(64 * 1024), false);
			res.data(bytes(0), true);
			expect(await answer).toBe(false);
			expect(held.size).toBe(0);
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

	// A body past its budget is refused at once: the lane sees the request
	// aborted, and the 413 waits for the rest, read and discarded.
	it('writes the 413 of a body that passes its budget once the rest has arrived', async () => {
		const { res, state } = bridge();
		res.data(bytes(MiB - 10), false);
		res.data(bytes(100), false);
		expect(state.aborted).toBe(true);
		expect(await answerBody(state)).toBe(null);
		res.data(bytes(4 * MiB), false);
		expect(res.calls).toEqual([]);
		res.data(bytes(100), true);
		expect(res.calls).toEqual(['status 413 Content Too Large', 'end false']);
		res.data(bytes(0), true);
		expect(res.calls).toEqual(['status 413 Content Too Large', 'end false']);
	});

	// Past the allowance the 413 closes the connection. It is written at the
	// check phase, so a request pipelined behind the body in the same read
	// finds it pending, and uWS closes rather than serve that request.
	it('writes the 413 with the close at the check phase once the rest runs past the drain allowance', async () => {
		const { res } = bridge();
		res.data(bytes(MiB), false);
		res.data(bytes(DRAIN_ALLOWANCE - 1), false);
		expect(res.calls).toEqual([]);
		res.data(bytes(2), false);
		res.data(bytes(100), true);
		expect(res.calls).toEqual([]);
		await turn();
		expect(res.calls).toEqual(['status 413 Content Too Large', 'end true']);
		await turn();
		expect(res.calls).toEqual(['status 413 Content Too Large', 'end true']);
	});

	it('writes no closing 413 for a client gone before the check phase', async () => {
		const { res } = bridge();
		res.data(bytes(MiB + DRAIN_ALLOWANCE + 1), false);
		res.aborted();
		await turn();
		expect(res.calls).toEqual([]);
	});

	it('writes no 413 once the client is gone', async () => {
		const { res, state } = bridge();
		res.data(bytes(2 * MiB), false);
		expect(state.aborted).toBe(true);
		// The abort callback is the refusal's own from here on.
		res.aborted();
		res.data(bytes(0), true);
		expect(res.calls).toEqual([]);
	});

	it('writes the 413 of the chunk that passes the budget and ends the body', async () => {
		const { res } = bridge();
		res.data(bytes(2 * MiB), true);
		expect(res.calls).toEqual(['status 413 Content Too Large', 'end false']);
	});

	// The rest of a body nothing uses is discarded up to the allowance past
	// what had arrived by then, under any budget. A declared rest past that
	// closes behind the answer once the read pass is over, and one of
	// undeclared length once it runs past it, still at the end of its read
	// pass, so the answer is pending while uWS parses what follows.
	it.each([
		['declared past the allowance', 64 * MiB, DRAIN_ALLOWANCE + 101, () => {}],
		['of undeclared length that runs past the allowance', 64 * MiB, NaN, (res) => { res.data(bytes(DRAIN_ALLOWANCE + 1), false); }],
		['declared past the allowance under a budget without a limit', Infinity, DRAIN_ALLOWANCE + 101, () => {}],
		['of undeclared length past the allowance under a budget without a limit', Infinity, NaN, (res) => { res.data(bytes(DRAIN_ALLOWANCE + 1), false); }]
	])('closes behind the answer to an unread body %s', async (_case, limit, length, more) => {
		const { res, state } = bridge(length, limit);
		res.data(bytes(100), false);
		const answer = answerBody(state);
		let decided;
		answer.then((close) => { decided = close; });
		more(res);
		await Promise.resolve();
		expect(decided).toBeUndefined();
		expect(await answer).toBe(true);
		expect(res.calls).toEqual([]);
	});

	it.each([
		['declared', 64 * MiB, 4 * MiB + DRAIN_ALLOWANCE],
		['of undeclared length', 64 * MiB, NaN],
		['under a budget without a limit', Infinity, NaN]
	])('keeps the connection of an unread body %s within the allowance past what had arrived', async (_case, limit, length) => {
		const { res, state } = bridge(length, limit);
		res.data(bytes(4 * MiB), false);
		const answer = answerBody(state);
		res.data(bytes(DRAIN_ALLOWANCE), false);
		await turn();
		res.data(bytes(0), true);
		expect(await answer).toBe(false);
	});

	it('counts the allowance from what had arrived when the reader cancelled', async () => {
		const { res, state, stream } = bridge(NaN, 64 * MiB);
		const reader = stream.getReader();
		res.data(bytes(1024), false);
		await reader.cancel();
		res.data(bytes(DRAIN_ALLOWANCE), false);
		const answer = answerBody(state);
		res.data(bytes(1), false);
		expect(await answer).toBe(true);
	});
});
