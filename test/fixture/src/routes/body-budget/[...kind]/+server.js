// What the request stream already holds: chunks a read hands back without
// waiting for the network. The reads run in microtasks, so no socket input
// can arrive while they are counted.
async function drainQueued(reader, chunks = null) {
	let queued = 0;
	for (;;) {
		let ready = false;
		const read = reader.read();
		read.then(() => { ready = true; }, () => { ready = true; });
		await null;
		await null;
		if (!ready) return { queued, read };
		const { done, value } = await read;
		if (done) return { queued, read: null };
		queued += value.byteLength;
		chunks?.push(value);
	}
}

export async function POST({ request, url }) {
	const id = url.searchParams.get('id');
	const states = globalThis.__bodyBudgetRequests ??= new Map();
	const state = { release: null, bytes: 0, aborted: false, finished: false, error: null };
	states.set(id, state);
	// Whether the bridge handed the request a body stream at all.
	if (url.searchParams.has('hasbody')) return new Response(String(request.body !== null));
	if (url.searchParams.has('echo')) {
		// Streams the request body back while reading it: the response is
		// under way long before the request body has arrived.
		const reader = request.body.getReader();
		return new Response(new ReadableStream({
			async pull(controller) {
				try {
					const { done, value } = await reader.read();
					if (done) { state.finished = true; controller.close(); return; }
					state.bytes += value.byteLength;
					controller.enqueue(value);
				} catch (error) {
					state.error = error.message;
					state.finished = true;
					// An application can swallow the failure and finish its
					// response as if nothing happened.
					if (url.searchParams.has('swallow')) {
						controller.enqueue(new TextEncoder().encode('swallowed'));
						controller.close();
					} else controller.error(error);
				}
			}
		}));
	}
	// Answers that leave the body unread, one per way the bridge can end.
	// `answered` marks the moment the application hands its answer over.
	state.answered = false;
	const answer = (response) => { state.answered = true; return response; };
	if (url.searchParams.has('redirect')) return new Response(null, { status: 303, headers: { location: '/' } });
	if (url.searchParams.has('nocontent')) return answer(new Response(null, { status: 204 }));
	if (url.searchParams.has('notmodified')) {
		const length = url.searchParams.get('notmodified');
		return answer(new Response(null, { status: 304, headers: length ? { 'content-length': length } : {} }));
	}
	if (url.searchParams.has('empty')) return new Response(new ReadableStream({ start(controller) { controller.close(); } }));
	if (url.searchParams.has('locked')) {
		const locked = new Response('locked');
		locked.body.getReader();
		return locked;
	}
	if (url.searchParams.has('neterror')) return Response.error();
	if (url.searchParams.has('streamed')) {
		let sent = 0;
		return new Response(new ReadableStream({
			async pull(controller) {
				if (sent++ === 2) { state.answered = true; controller.close(); return; }
				await new Promise(resolve => setTimeout(resolve, 20));
				controller.enqueue(new TextEncoder().encode('part;'));
			}
		}));
	}
	if (url.searchParams.has('flood')) {
		// A streamed response larger than the socket buffers can hold, so a
		// client that does not read it backs it up. `pulled` counts the chunks
		// the adapter asked for.
		const chunks = Number(url.searchParams.get('flood'));
		const chunk = new Uint8Array(256 * 1024).fill(102);
		state.pulled = 0;
		return new Response(new ReadableStream({
			pull(controller) {
				if (state.pulled === chunks) { state.answered = true; controller.close(); return; }
				state.pulled++;
				controller.enqueue(chunk);
			}
		}, { highWaterMark: 0 }));
	}
	if (url.searchParams.has('rebuild')) {
		// Rebuilding a Request locks the original body and reads one chunk.
		state.rebuilt = new Request(request);
		return answer(new Response('refused', { status: 403 }));
	}
	if (url.searchParams.has('stopped')) {
		// Reads a chunk, holds the body until released, and answers without
		// reading on.
		const reader = request.body.getReader();
		if (!url.searchParams.has('unread')) await reader.read();
		await new Promise(resolve => { state.release = resolve; });
		state.reader = reader;
		return answer(new Response('stopped'));
	}
	if (url.searchParams.has('streamedstopped')) {
		// Locks the body without reading it and streams a short response across
		// turns so it enters chunked streaming rather than completing synchronously.
		state.reader = request.body.getReader();
		let sent = 0;
		return new Response(new ReadableStream({
			async pull(controller) {
				if (sent > 0) await new Promise(resolve => setTimeout(resolve, 15));
				if (sent++ === 2) { state.answered = true; controller.close(); return; }
				controller.enqueue(new TextEncoder().encode('part;'));
			}
		}));
	}
	if (url.searchParams.has('slowreader')) {
		// Returns before the body has arrived and reads it on, waiting a timer
		// turn after every chunk as a reader that writes each one somewhere
		// would.
		const reader = request.body.getReader();
		(async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					state.bytes += value.byteLength;
					await new Promise(resolve => setTimeout(resolve, 0));
				}
			} catch (error) {
				state.error = error.message;
			} finally { state.finished = true; }
		})();
		return answer(new Response('accepted', { status: 202 }));
	}
	if (url.searchParams.has('lockcancel')) {
		await request.body.getReader().cancel();
		return new Response('cancelled');
	}
	if (url.searchParams.has('respondFirst')) {
		// The response is under way before the body is read at all. With
		// `lockFirst` the body is locked before the response starts and read
		// later; without it nothing holds the body until released. A failed
		// read is reported in the response, which then completes.
		const early = url.searchParams.has('lockFirst') ? request.body.getReader() : null;
		return new Response(new ReadableStream({
			start(controller) { controller.enqueue(new TextEncoder().encode('started:')); },
			async pull(controller) {
				await new Promise(resolve => { state.release = resolve; });
				if (state.cancelled) return;
				try {
					const reader = early ?? request.body.getReader();
					const { queued, read } = await drainQueued(reader);
					state.queued = queued;
					state.bytes = queued;
					for (let next = read; next; next = reader.read()) {
						const { done, value } = await next;
						if (done) break;
						state.bytes += value.byteLength;
					}
				} catch (error) {
					state.error = error.message;
					controller.enqueue(new TextEncoder().encode('error:' + error.message));
					controller.close();
					return;
				} finally {
					state.finished = true;
				}
				controller.enqueue(new TextEncoder().encode(String(state.bytes)));
				controller.close();
			},
			cancel() {
				queueMicrotask(() => {
					state.aborted = request.signal.aborted;
					state.cancelled = true;
					state.release?.();
				});
			}
		}));
	}
	if (url.searchParams.has('step')) {
		// Reads what the stream holds each time the test asks, leaving one read
		// waiting for the next chunk, until released.
		const reader = request.body.getReader();
		let waiting = null;
		state.step = async () => {
			const { queued, read } = await drainQueued(reader);
			state.bytes += queued;
			waiting = read;
		};
		await new Promise(resolve => { state.release = resolve; });
		for (let next = waiting ?? reader.read(); ; next = reader.read()) {
			const { done, value } = await next;
			if (done) break;
			state.bytes += value.byteLength;
		}
		state.finished = true;
		return new Response(String(state.bytes));
	}
	if (url.searchParams.has('background')) {
		// Returns its answer before the body has arrived and keeps reading it.
		const reader = request.body.getReader();
		(async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					state.bytes += value.byteLength;
				}
			} catch (error) {
				state.error = error.message;
			} finally { state.finished = true; }
		})();
		return answer(new Response('accepted', { status: 202 }));
	}
	try {
		if (url.searchParams.has('signal')) {
			// Holds the body unread until the client goes away.
			await new Promise(resolve => {
				state.release = resolve;
				request.signal.addEventListener('abort', resolve, { once: true });
			});
			state.aborted = request.signal.aborted;
			return new Response('released');
		}
		if (url.searchParams.has('hold')) await new Promise(resolve => { state.release = resolve; });
		if (url.searchParams.has('measure')) {
			const reader = request.body.getReader();
			const chunks = url.searchParams.has('mirror') ? [] : null;
			const { queued, read } = await drainQueued(reader, chunks);
			state.queued = queued;
			let total = queued;
			for (let next = read; next; ) {
				const { done, value } = await next;
				if (done) break;
				total += value.byteLength;
				chunks?.push(value);
				next = reader.read();
			}
			return new Response(chunks ? Buffer.concat(chunks, total) : String(total));
		}
		if (url.searchParams.has('ignore')) {
			return answer(new Response('ignored', url.searchParams.has('connhdr') ? { headers: { connection: 'keep-alive' } } : undefined));
		}
		if (url.searchParams.has('cancel')) {
			await request.body.cancel();
			return new Response('cancelled');
		}
		if (request.headers.get('content-type')?.startsWith('multipart/form-data')) {
			const data = await request.formData();
			return new Response(String(data.get('file').size));
		}
		for await (const chunk of request.body) state.bytes += chunk.byteLength;
		return new Response(String(state.bytes));
	} catch {
		state.aborted = request.signal.aborted;
		// Even an application swallowing a body failure cannot turn a
		// transport limit into success or replace its deterministic 413.
		return new Response('caught', { status: 200 });
	} finally { state.finished = true; }
}

export const PUT = POST;
export const DELETE = POST;

// A GET body is never read; this answers one whatever it carries.
export function GET() {
	return new Response('got');
}
