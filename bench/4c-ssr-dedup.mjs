// Synthetic SSR deduplication: concurrent requests to the same anonymous URL share one
// render call through this fixture's promise map. The production InflightRender owns
// and cancels individual waiters. This fixture measures sharing with no disconnects.
// A request leads a render others may wait for only once a
// render of its URL for its Accept gave a complete public answer (the runtime's PublicKeys),
// a request waits only for a render started for the same Accept, every uncredentialed GET
// is read through the same capped body read before it is written, and the answer is
// shared only when the runtime's own responseMayBeShared allows it.
// Uses a 5ms artificial render delay so concurrent requests pile up.
// Exposes GET /stats to report render call count for benchmarking.
import uWS from 'uWebSockets.js';
import { PublicKeys, readBodyUpTo, requestMayShare, responseMayBeShared } from '../src/runtime/handler/ssr-dedup.js';

const PORT = parseInt(process.env.PORT || '9001');
const textDecoder = new TextDecoder();
const origin = `http://localhost:${PORT}`;

let renderCalls = 0;

const MAX_DEDUP = 500;
const MAX_DEDUP_ACCEPTS = 4;
const MAX_DEDUP_BODY = 512 * 1024;
/** @type {Map<string, { accept: string | undefined, shared: Promise<{ status: number, body: Uint8Array } | null> }[]>} */
const inflight = new Map();
let held = 0;
const publicKeys = new PublicKeys({ keys: 1024, accepts: MAX_DEDUP_ACCEPTS, ttl: 30000, keyLength: 2048, acceptLength: 512 });

async function respond(_request) {
	renderCalls++;
	await new Promise((r) => setTimeout(r, 5)); // simulate 5ms render cost
	return new Response('Hello World', {
		status: 200,
		headers: { 'content-type': 'text/plain', 'cache-control': 'public, max-age=60' },
	});
}

uWS.App().any('/*', (res, req) => {
	const pathname = req.getUrl();

	if (pathname === '/stats') {
		res.cork(() => {
			res.writeStatus('200 OK');
			res.writeHeader('content-type', 'application/json');
			res.end(JSON.stringify({ renderCalls }));
		});
		return;
	}
	if (pathname === '/reset') {
		renderCalls = 0;
		res.cork(() => { res.writeStatus('200 OK').end('ok'); });
		return;
	}

	const method = req.getMethod();
	const query = req.getQuery();
	const METHOD = method.toUpperCase();
	const url = query ? `${pathname}?${query}` : pathname;
	const headers = {};
	req.forEach((key, value) => { headers[key] = value; });
	textDecoder.decode(res.getRemoteAddressAsText());

	const state = { aborted: false };
	res.onAborted(() => { state.aborted = true; });

	const write = (status, body) => {
		if (state.aborted) return;
		res.cork(() => {
			res.writeStatus(String(status));
			res.writeHeader('content-type', 'text/plain');
			res.end(body);
		});
	};

	(async () => {
		try {
			const request = new Request(origin + url, {
				method: METHOD,
				headers: Object.entries(headers),
				duplex: 'half',
			});
			const shareKey = METHOD === 'GET' && !headers.cookie && !headers.authorization
				? (requestMayShare(headers) ? 'GET\0' + origin + '\0' + url : null)
				: undefined;

			if (shareKey !== undefined) {
				// Client disconnects are not modelled: a leader here always answers.
				const key = shareKey;
				const existing = key === null ? undefined : inflight.get(key)?.find((r) => r.accept === headers.accept);
				if (existing !== undefined) {
					const shared = await existing.shared;
					if (state.aborted) return;
					if (shared) { write(shared.status, shared.body); return; }
					// The leader's answer was not shareable: render our own.
				}
				let resolveShared = null;
				let holds = false;
				const renders = key === null ? undefined : inflight.get(key);
				if (key !== null && existing === undefined && held < MAX_DEDUP && (renders === undefined || renders.length < MAX_DEDUP_ACCEPTS) && publicKeys.has(key, headers.accept)) {
					const sharedPromise = new Promise((r) => { resolveShared = r; });
					const entry = { accept: headers.accept, shared: sharedPromise };
					if (renders === undefined) inflight.set(key, [entry]);
					else renders.push(entry);
					holds = true;
					held++;
					sharedPromise.finally(() => {
						const list = inflight.get(key);
						if (list === undefined) return;
						list.splice(list.indexOf(entry), 1);
						if (list.length === 0) inflight.delete(key);
					});
				}
				const settle = (shared) => { if (resolveShared !== null) resolveShared(shared); };
				try {
					const response = await respond(request);
					if (state.aborted) { settle(null); return; }
					if (!holds && held >= MAX_DEDUP) {
						write(response.status, new Uint8Array(await response.arrayBuffer()));
						return;
					}
					if (!holds) { holds = true; held++; }
					const read = await readBodyUpTo(response.body, MAX_DEDUP_BODY);
					if (state.aborted) {
						settle(null);
						if (!read.complete) read.stream.cancel().catch(() => {});
						return;
					}
					const shareable = read.complete && responseMayBeShared(response);
					if (key !== null) publicKeys.note(key, headers.accept, shareable);
					settle(shareable ? { status: response.status, body: read.bytes } : null);
					write(response.status, read.complete ? read.bytes : new Uint8Array(await new Response(read.stream).arrayBuffer()));
				} catch (err) {
					settle(null);
					throw err;
				} finally {
					if (holds) held--;
				}
				return;
			}

			// Requests that cannot share a render
			const response = await respond(request);
			if (state.aborted) return;
			write(response.status, new Uint8Array(await response.arrayBuffer()));
		} catch {
			if (!state.aborted) {
				res.cork(() => { res.writeStatus('500 Internal Server Error').end(); });
			}
		}
	})();
}).listen('127.0.0.1', PORT, (sock) => {
	if (sock) console.log(`[ssr-dedup] listening on :${PORT}`);
	else { console.error('failed'); process.exit(1); }
});
