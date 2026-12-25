import {
	createStreamRecordReader, encodeStreamClose, encodeStreamMessage,
	MAX_EXPRESSIBLE_STREAM_MESSAGE_BYTES, MAX_PENDING_STREAM_RECORDS,
	MAX_STREAM_MESSAGE_BYTES, MIN_STREAM_MESSAGE_BYTES, STREAM_ERROR, StreamRecordError
} from './client-stream-records.js';
import { clearTimer, setTimer } from './client-runtime.js';

const CLOSE_TIMEOUT_MS = 5000;
// The rest of the attempt's 15 seconds is left to the closing handshake.
const WELCOME_TIMEOUT_MS = 10_000;

/** @param {string} url */
export function reliableStreamUrl(url) {
	const target = new URL(url);
	if (target.protocol !== 'https:' || target.username || target.password || url.includes('#') || /[\x00-\x1f\x7f]/.test(url)) {
		throw new TypeError('WebTransport requires an HTTPS URL without user info or fragments');
	}
	if (!target.searchParams.getAll('lantean-cap').includes('lantean.reliable:1')) {
		// Preserve the original query bytes for endpoints with signed parameters.
		return target.href + (target.search ? '&' : target.href.endsWith('?') ? '' : '?') + 'lantean-cap=lantean.reliable%3A1';
	}
	return target.href;
}

/** @param {string | ArrayBuffer | ArrayBufferView} data */
function parseControl(data) {
	if (typeof data !== 'string') return null;
	try { return JSON.parse(data); } catch { return null; }
}

/** @param {unknown} ref */
function hasRef(ref) {
	return typeof ref === 'number' || typeof ref === 'string';
}

/** @param {unknown} offset */
function recoveryOffset(offset) {
	return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0;
}

/** @param {typeof WebTransportError} ErrorType @param {number} streamErrorCode */
function webTransportStreamError(ErrorType, streamErrorCode) {
	// Browsers have shipped both constructor forms. Check the code because an
	// older constructor can accept an object as its message and ignore the code.
	try {
		const error = new ErrorType(/** @type {any} */ ({ streamErrorCode }));
		if (error.streamErrorCode === streamErrorCode) return error;
	} catch { /* two-argument constructor */ }
	return new ErrorType('', { streamErrorCode });
}

/**
 * A server-initiated stream is outside the reliable binding. Refuse its
 * directions without touching the client-initiated lane.
 * @param {ReadableStream<ReadableStream<Uint8Array> | WebTransportBidirectionalStream>} streams
 * @param {WebTransportError} reason
 */
async function refuseIncomingStreams(streams, reason) {
	const incoming = streams.getReader();
	try {
		for (;;) {
			const { done, value } = await incoming.read();
			if (done) return;
			if ('readable' in value) {
				void value.readable.cancel(reason).catch(() => {});
				void value.writable.abort(reason).catch(() => {});
			} else {
				void value.cancel(reason).catch(() => {});
			}
		}
	} catch { /* the session ended */ }
	finally { incoming.releaseLock(); }
}

/** @param {unknown} ref @returns {ref is number | string} */
function hasResumeRef(ref) {
	return typeof ref === 'string' || (typeof ref === 'number' && Number.isSafeInteger(ref));
}

// The reliable binding must give up unanswered recoveries after a size reset.
// Keep counts per lane independently from the topic plane's ordinary retry state.
export function createRecoveryLedger() {
	/** @type {Map<string, { requests: number, recover: boolean }>} */
	const subscribe = new Map();
	/** @type {Set<string>} */
	const unkeyedResume = new Set();
	let unkeyedResumeRequests = 0;
	/** @type {Array<{ ref: number | string, topics: Set<string> }>} */
	const keyedResumes = [];
	let legacyUnkeyedAcks = 0;

	/** @param {unknown} topic @param {unknown} offset */
	function addSubscribe(topic, offset) {
		if (typeof topic !== 'string') return;
		const entry = subscribe.get(topic) ?? { requests: 0, recover: false };
		entry.requests++;
		entry.recover ||= recoveryOffset(offset);
		subscribe.set(topic, entry);
	}

	return {
		/** @param {any} frame */
		sent(frame) {
			if (frame?.type === 'subscribe' && hasRef(frame.ref)) addSubscribe(frame.topic, frame.recover?.offset);
			if (frame?.type === 'subscribe-batch' && hasRef(frame.ref) && Array.isArray(frame.topics)) {
				for (const topic of frame.topics) if (typeof topic === 'string') addSubscribe(topic, frame.recover?.[topic]?.offset);
			}
			if (frame?.type === 'resume' && typeof frame.sessionId === 'string' && frame.lastSeenSeqs && typeof frame.lastSeenSeqs === 'object') {
				if (hasResumeRef(frame.ref)) {
					/** @type {Set<string>} */
					const topics = new Set();
					for (const [topic, offset] of Object.entries(frame.lastSeenSeqs)) if (recoveryOffset(offset)) topics.add(topic);
					keyedResumes.push({ ref: frame.ref, topics });
				} else {
					unkeyedResumeRequests++;
					for (const [topic, offset] of Object.entries(frame.lastSeenSeqs)) if (recoveryOffset(offset)) unkeyedResume.add(topic);
				}
			}
		},
		/** @param {any} frame */
		received(frame) {
			if ((frame?.type === 'subscribed' || frame?.type === 'subscribe-denied') && hasRef(frame.ref)) {
				const entry = subscribe.get(frame.topic);
				if (entry && --entry.requests === 0) subscribe.delete(frame.topic);
			}
			if (frame?.type === 'resumed') {
				if (hasResumeRef(frame.ref)) {
					const idx = keyedResumes.findIndex((entry) => entry.ref === frame.ref);
					if (idx !== -1) {
						keyedResumes.splice(idx, 1);
						if (legacyUnkeyedAcks > 0 && keyedResumes.length <= legacyUnkeyedAcks) {
							keyedResumes.length = 0;
							legacyUnkeyedAcks = 0;
						}
					}
				} else if (unkeyedResumeRequests > 0) {
					if (--unkeyedResumeRequests === 0) unkeyedResume.clear();
				} else if (keyedResumes.length === 1) {
					// Conservative 1-entry interop fallback: a legacy server that
					// predates `resume.ref` replies with unkeyed `{"type":"resumed"}`.
					keyedResumes.shift();
					legacyUnkeyedAcks = 0;
				} else if (keyedResumes.length > 1) {
					legacyUnkeyedAcks++;
					if (legacyUnkeyedAcks >= keyedResumes.length) {
						keyedResumes.length = 0;
						legacyUnkeyedAcks = 0;
					}
				}
			}
		},
		unanswered() {
			/** @type {Set<string>} */
			const out = new Set(unkeyedResume);
			for (const entry of keyedResumes) {
				for (const topic of entry.topics) out.add(topic);
			}
			for (const [topic, entry] of subscribe) if (entry.recover) out.add(topic);
			return out;
		}
	};
}

/** @typedef {{ code: number, reason: string }} StreamClose */

/**
 * One session and its single client-opened bidi stream. The connection state
 * machine sees the same message and close interface as the default carriage.
 * @param {string} url
 * @param {() => string} hello - the text of the hello frame
 */
export function openReliableStream(url, hello) {
	const transport = new globalThis.WebTransport(reliableStreamUrl(url));
	const TransportError = globalThis.WebTransportError;
	const recovery = createRecoveryLedger();
	let readyState = 0;
	let sendMessageLimit = MAX_STREAM_MESSAGE_BYTES;
	let pendingByteLimit = MAX_STREAM_MESSAGE_BYTES;
	let pendingBytes = 0;
	let pendingRecords = 0;
	let writesDone = Promise.resolve();
	/** The hello that went out before welcome, until the connection sends its own. */
	let earlyHello = /** @type {string | null} */ (null);
	let recordRejected = false;
	let sendFinished = false;
	let receiveFinished = false;
	let terminal = false;
	let sessionClosed = false;
	let responseFinished = false;
	/** The wait for welcome, later the wait for the peer to end its side. @type {ReturnType<typeof setTimer> | null} */
	let peerTimer = null;
	/** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
	let reader = null;
	/** @type {WritableStreamDefaultWriter<Uint8Array> | null} */
	let writer = null;
	/** @type {StreamClose | null} */
	let peerClose = null;

	/** @param {number} error @param {number} [reportedError] */
	function reset(error, reportedError = error) {
		if (terminal) return;
		const reason = webTransportStreamError(TransportError, error);
		const aborted = sendFinished ? undefined : writer?.abort(reason);
		const cancelled = receiveFinished ? undefined : reader?.cancel(reason);
		finish(reportedError, Promise.allSettled([aborted, cancelled]));
	}

	/** @param {number} [error] @param {Promise<unknown>} [streamClosing] */
	function finish(error, streamClosing = Promise.resolve()) {
		if (terminal) return;
		terminal = true;
		readyState = 3;
		if (peerTimer !== null) clearTimer(peerTimer);
		const close = /** @type {StreamClose} */ (peerClose ?? { code: 1006, reason: '' });
		Promise.resolve().then(() => {
			if (error === STREAM_ERROR.RECORD_TOO_LARGE) {
				for (const topic of recovery.unanswered()) {
					socket.onmessage?.({ data: JSON.stringify({ topic: '__replay:' + topic, event: 'truncated', data: null }) });
				}
			}
			socket.onclose?.(close);
		});
		if (sessionClosed) return;
		const deadline = setTimer(closeSession, CLOSE_TIMEOUT_MS);
		streamClosing.then(() => {
			clearTimer(deadline);
			closeSession();
		});
	}

	function closeSession() {
		if (sessionClosed) return;
		sessionClosed = true;
		try { transport.close(); } catch { /* session already ended */ }
	}

	/** @param {unknown} error */
	function failed(error) {
		if (terminal) return;
		if (error instanceof StreamRecordError) reset(error.code);
		else if (error instanceof TransportError && typeof error.streamErrorCode === 'number') reset(error.streamErrorCode);
		else finish();
	}

	/** @param {number} [code] @param {string} [reason] */
	function closeWriter(code, reason) {
		if (responseFinished) return;
		if (!writer) { finish(); return; }
		const record = encodeStreamClose(code, reason);
		responseFinished = true;
		readyState = 2;
		clearTimer(peerTimer);
		peerTimer = setTimer(() => reset(STREAM_ERROR.NO_ERROR), CLOSE_TIMEOUT_MS);
		const close = writer.close.bind(writer);
		writer.write(record).then(close).then(() => {
			sendFinished = true;
			if (receiveFinished) finish();
		}, failed);
	}

	const decode = createStreamRecordReader((data) => {
		const frame = parseControl(data);
		if (readyState === 0) {
			if (frame?.type !== 'welcome' || typeof frame.sessionId !== 'string') return;
			if (Number.isSafeInteger(frame.maxPayloadLength) && frame.maxPayloadLength >= 1) {
				sendMessageLimit = Math.min(Math.max(MIN_STREAM_MESSAGE_BYTES, frame.maxPayloadLength), MAX_EXPRESSIBLE_STREAM_MESSAGE_BYTES);
				pendingByteLimit = Math.max(MAX_STREAM_MESSAGE_BYTES, sendMessageLimit);
			}
			clearTimer(peerTimer);
			readyState = 1;
			socket.onopen?.();
		}
		if (readyState === 1) {
			recovery.received(frame);
			socket.onmessage?.({ data });
		}
	}, (code, reason) => {
		peerClose = { code, reason };
		closeWriter(code === 1005 ? undefined : code, reason);
	});

	/** @param {string | ArrayBuffer | ArrayBufferView | undefined} data */
	function write(data) {
		let encoded = false;
		try {
			const { record, messageBytes } = encodeStreamMessage(data === undefined ? 'undefined' : data, sendMessageLimit);
			encoded = true;
			if (pendingBytes + messageBytes > pendingByteLimit || pendingRecords >= MAX_PENDING_STREAM_RECORDS) {
				reset(STREAM_ERROR.SLOW_CONSUMER);
				return false;
			}
			pendingBytes += messageBytes;
			pendingRecords++;
			if (typeof data === 'string' && data.startsWith('{"type":')) recovery.sent(parseControl(data));
			writesDone = writer.write(record).then(() => {
				pendingBytes -= messageBytes;
				pendingRecords--;
			}, failed);
			return true;
		} catch (error) {
			// Encoding failures belong to the record and survive reconnect.
			recordRejected = !encoded;
			failed(error);
			return false;
		}
	}

	const socket = {
		get readyState() { return readyState; },
		get bufferedAmount() { return pendingBytes; },
		get writesDone() { return writesDone; },
		get recordRejected() { return recordRejected; },
		binaryType: 'arraybuffer',
		/** @type {(() => void) | null} */
		onopen: null,
		/** @type {((event: { data: string | ArrayBuffer }) => void) | null} */
		onmessage: null,
		/** Every piece that arrives, also of a message that is not complete yet. */
		onprogress: null,
		/** @type {((event: StreamClose) => void) | null} */
		onclose: null,
		onerror: null,
		/** @param {string | ArrayBuffer | ArrayBufferView | undefined} data */
		send(data) {
			if (readyState !== 1 || !writer) return false;
			const sent = earlyHello;
			earlyHello = null;
			return data === sent || write(data);
		},
		/** @param {number} [code] @param {string} [reason] */
		close(code, reason) {
			if (readyState === 0) { finish(); return; }
			if (readyState !== 1) return;
			closeWriter(code, reason);
		},
		// A frozen page cannot wait for the peer or a close timer.
		closeImmediate() {
			closeSession();
			finish();
		}
	};

	(async () => {
		await transport.ready;
		if (terminal) return;
		const rejectedStream = webTransportStreamError(TransportError, STREAM_ERROR.STREAM_LIMIT);
		void refuseIncomingStreams(transport.incomingBidirectionalStreams, rejectedStream);
		void refuseIncomingStreams(transport.incomingUnidirectionalStreams, rejectedStream);
		const stream = await transport.createBidirectionalStream();
		if (terminal) return;
		reader = stream.readable.getReader();
		writer = stream.writable.getWriter();
		// A browser may announce the stream only with its first data, and the
		// server cannot send welcome on a stream it has not heard of.
		earlyHello = hello();
		peerTimer = setTimer(() => closeWriter(1002, 'welcome timeout'), WELCOME_TIMEOUT_MS);
		write(earlyHello);
		while (!terminal) {
			let record;
			try { record = await reader.read(); }
			catch (error) {
				receiveFinished = true;
				if (error instanceof TransportError && typeof error.streamErrorCode === 'number') {
					// The peer's RESET_STREAM ends the receive direction. Answer with
					// NO_ERROR and retain its code for recovery accounting.
					reset(STREAM_ERROR.NO_ERROR, error.streamErrorCode);
				} else failed(error);
				return;
			}
			if (terminal) return;
			const { done, value } = record;
			if (done) {
				receiveFinished = true;
				decode.finish();
				if (sendFinished) finish();
				else if (!peerClose) reset(STREAM_ERROR.NO_ERROR);
				return;
			}
			if (readyState === 1) socket.onprogress?.();
			decode.read(value);
		}
	})().catch(failed);
	transport.closed.then(() => { if (!reader) finish(); }, failed);
	return socket;
}
