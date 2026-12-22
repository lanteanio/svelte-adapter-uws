import { clearImmediateTimer, setImmediateTimer } from '../runtime.js';
import { responseChunkBytes } from './response-body.js';

/**
 * @typedef {{ spent: boolean, turn?: Promise<void>, timer?: any }} ReadAllowance
 */

/** Stop the one check-phase deadline when its buffered prefix is released. */
export function releaseReadAllowance(allowance) {
	if (allowance.timer !== undefined) clearImmediateTimer(allowance.timer);
	allowance.timer = undefined;
	allowance.turn = undefined;
	allowance.spent = true;
}

/**
 * Preserve ready finite bodies without holding output on a later I/O read.
 * The microtask fast path covers a read that settles within two microtasks,
 * which every ready string, bytes or start-enqueued body does. Later settlement
 * races one shared check-phase deadline for the whole buffered prefix, so a
 * chain of ready transforms can finish in this turn without renewing it.
 * The pending read is handed to the streaming owner exactly once.
 * @param {ReadableStreamDefaultReader<unknown>} reader
 * @param {ReadAllowance} [allowance]
 */
export async function readReady(reader, allowance) {
	let settled = false;
	let failed = false;
	let result;
	let failure;
	let owned = false;
	const pending = reader.read();
	pending.then(value => { result = value; settled = true; }, error => { failure = error; failed = true; settled = true; });
	try {
		await Promise.resolve();
		// A ready Fetch body (a string or bytes Response) settles its next read
		// one microtask later; waiting for it keeps the deadline timer to reads
		// that are actually pending.
		if (!settled) await Promise.resolve();
		if (!settled && !allowance?.spent) {
			if (!allowance) { allowance = { spent: false }; owned = true; }
			const budget = allowance;
			budget.turn ??= new Promise(resolve => {
				budget.timer = setImmediateTimer(() => {
					budget.timer = undefined;
					budget.spent = true;
					resolve();
				});
			});
			await Promise.race([pending, budget.turn]);
		}
		if (failed) throw failure;
		return settled ? result : { pending };
	} finally {
		if (owned) releaseReadAllowance(allowance);
	}
}

/** Bodies that held nothing. A Response with one can be answered again. */
const emptyBodies = new WeakSet();

/** @param {ReadableStream<unknown>} body */
export function noteEmptyBody(body) {
	emptyBodies.add(body);
}

/**
 * Whether a body that is locked or was read before held something, which no
 * later answer can send. Another request may be finding out right now that it
 * is empty, so an unknown body gets one check phase.
 *
 * @param {ReadableStream<unknown>} body
 */
export async function bodyIsSpent(body) {
	if (!emptyBodies.has(body)) await new Promise((resolve) => setImmediateTimer(() => resolve(undefined)));
	return !emptyBodies.has(body);
}

/**
 * Cancel a body that is not sent. An empty one is noted first, since its
 * Response can still be answered again. Finding out takes a read, so it is
 * done for byte streams, which Fetch makes of a string or bytes; a default
 * stream comes from the application and is not pulled.
 *
 * @param {ReadableStream<unknown> | null} body
 */
export async function discardBody(body) {
	if (body === null || body.locked) return;
	try {
		body.getReader({ mode: 'byob' }).releaseLock(); // throws for a default stream
		const reader = body.getReader();
		if ((await readReady(reader)).done) noteEmptyBody(body);
		reader.releaseLock();
	} catch { /* a failed body is cancelled as well */ }
	body.cancel().catch(() => {});
}

// Chunks below this size are copied together, so a body written in many small
// pieces costs its bytes and not one object for each piece.
const SMALL_CHUNK = 1024;
const BLOCK_SIZE = 16384;

/** Chunks read ahead of the response, in order. */
class ReadyChunks {
	constructor() {
		/** @type {Uint8Array[]} */
		this.parts = [];
		/** @type {Buffer | null} */
		this.block = null;
		this.from = 0;
		this.to = 0;
	}

	/** @param {Uint8Array} bytes */
	add(bytes) {
		const size = bytes.byteLength;
		if (size === 0) return;
		if (size >= SMALL_CHUNK) {
			this.seal();
			this.parts.push(bytes);
			return;
		}
		if (this.block === null || this.to + size > BLOCK_SIZE) {
			this.seal();
			this.block = Buffer.allocUnsafeSlow(BLOCK_SIZE);
			this.from = this.to = 0;
		}
		this.block.set(bytes, this.to);
		this.to += size;
	}

	seal() {
		if (this.block !== null && this.to > this.from) this.parts.push(this.block.subarray(this.from, this.to));
		this.from = this.to;
	}
}

/**
 * Read on from the first two chunks of a body while the next one is ready.
 * The reads share one allowance, so the whole prefix waits at most one check
 * phase, and it stops once it holds more than `limit` bytes. The abort path
 * cancels the reader, which ends a pending read here as well.
 *
 * @param {ReadableStreamDefaultReader<unknown>} reader
 * @param {Uint8Array} first
 * @param {Uint8Array} second
 * @param {number} limit
 * @param {ReadAllowance} allowance
 * @param {{ aborted: boolean }} state
 * @returns {Promise<{ done: boolean, parts: Uint8Array[], total: number, pending: Promise<ReadableStreamReadResult<unknown>> | null }>}
 *   done: the parts are the whole body; otherwise `pending` is the read under
 *   way, or null when the limit ended the phase
 */
export async function readReadyChunks(reader, first, second, limit, allowance, state) {
	const chunks = new ReadyChunks();
	chunks.add(first);
	chunks.add(second);
	let total = first.byteLength + second.byteLength;
	let done = false;
	let pending = null;
	let emptyReads = 0;
	while (total <= limit && !state.aborted) {
		const next = await readReady(reader, allowance);
		if (next.pending) { pending = next.pending; break; }
		if (next.done) { done = true; break; }
		const bytes = responseChunkBytes(next.value);
		if (bytes.byteLength === 0) {
			if (++emptyReads > 1024) break;
			continue;
		}
		emptyReads = 0;
		total += bytes.byteLength;
		chunks.add(bytes);
	}
	chunks.seal();
	return { done, parts: chunks.parts, total, pending };
}
