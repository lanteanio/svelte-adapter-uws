const reads = new Map();
const holds = new Map();
const streams = new Map();

/** How the hook's `request.signal` behaved while it waited on it. */
function holdOnSignal(request, id, ms) {
	const record = { started: true, aborted: false, reason: null, message: null, settled: false };
	holds.set(id, record);
	return new Promise((resolve) => {
		const timer = setTimeout(finish, ms);
		request.signal.addEventListener('abort', () => {
			record.aborted = true;
			record.reason = request.signal.reason?.name ?? null;
			record.message = request.signal.reason?.message ?? null;
			finish();
		}, { once: true });
		function finish() {
			clearTimeout(timer);
			record.settled = true;
			resolve({});
		}
	});
}

export async function authenticate({ request, headers }) {
	const id = headers['x-body-probe'];
	if (headers['x-body-status'] === '1') {
		const kind = headers['x-probe-kind'];
		return Response.json((kind === 'hold' ? holds : kind === 'stream' ? streams : reads).get(id) ?? null);
	}
	if (headers['x-signal-hold']) {
		// Read the body first when asked, so a disconnect lands after it arrived.
		if (headers['x-hold-after-body'] === '1') await request.text();
		return holdOnSignal(request, id, Number(headers['x-signal-hold']));
	}
	if (headers['x-response-stream'] === '1') {
		// A Response body that never ends by itself and records its cancel:
		// `started` once its first chunk was pulled. `x-late-ms` returns it only
		// after that long, and `x-response-status` gives it a status no answer
		// can carry.
		const record = { started: false, cancelled: false, returned: false };
		streams.set(id, record);
		if (headers['x-late-ms']) await new Promise((resolve) => setTimeout(resolve, Number(headers['x-late-ms'])));
		record.returned = true;
		const response = new Response(new ReadableStream({
			pull(controller) {
				if (!record.started) {
					record.started = true;
					controller.enqueue(new Uint8Array(8));
				}
				return new Promise(() => {});
			},
			cancel() { record.cancelled = true; }
		}));
		if (headers['x-response-status']) Object.defineProperty(response, 'status', { value: Number(headers['x-response-status']) });
		return response;
	}
	const method = headers['x-body-reader'];
	if (!method) return {};
	const state = { started: true, settled: false, rejected: false };
	reads.set(id, state);
	try {
		const value = await request[method]();
		state.value = method === 'formData' ? Object.fromEntries(value) : value;
		return Response.json(state.value);
	} catch (error) {
		state.rejected = true;
		state.error = error.message;
		throw error;
	} finally {
		state.settled = true;
	}
}
