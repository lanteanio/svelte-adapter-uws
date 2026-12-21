// A route whose answer depends on the caller, for checking which concurrent
// GETs may be handed one render. Every render waits `delay` ms (default 300)
// so a second request arrives while the first is still rendering.
//
// Each of these is read from a request header of the same name prefixed
// `x-`, falling back to the query parameter, so one caller of a target can
// answer differently from the others:
//   delay     how long the render takes
//   cc        the Cache-Control the response carries (`none` or absent: none)
//   vary      the Vary it carries
//   cookie    any value adds a Set-Cookie
//   encoding  `gzip` gzips the body and says so in Content-Encoding
//   status    the status, `206` with a Content-Range
//   stream    any value sends the body in two parts, the second 50 ms later
//   hold      sends the whole body only after this many ms, so a reader of
//             the response waits for its first chunk
//   late      any value adds a Set-Cookie while the body is being read
//   after     change headers once the body has been read
//   forge     a status the response reports after it was built (204 and
//             the like, which the Response constructor refuses with a body)
//   ?guard=1  answers 401 unless the request carries `x-scrape-token: open`,
//             the shape of a route that authorizes on a header of its own
//   ?full=1   pads a ready body to the 512 KiB sharing limit
//   ?stats=1  answers { renders, active, peak, guards } for this worker;
//             with ?reset=1 the peak starts over from the renders active now
//
// The body names the `x-context` request header and the Accept it rendered
// for, so a client can tell its own render from someone else's.
import { gzipSync } from 'node:zlib';

const encoder = new TextEncoder();
let renders = 0;
let active = 0;
let peak = 0;
let guards = 0;
let changes = 0;

export async function GET({ url, request }) {
	if (url.searchParams.has('stats')) {
		if (url.searchParams.has('reset')) peak = active;
		return Response.json({ renders, active, peak, guards, changes }, { headers: { 'cache-control': 'no-store' } });
	}
	const choice = (name) => request.headers.get('x-' + name) ?? url.searchParams.get(name);
	renders++;
	active++;
	if (active > peak) peak = active;
	try {
		await new Promise((resolve) => setTimeout(resolve, Number(choice('delay') ?? 300)));
	} finally {
		active--;
	}
	const headers = new Headers({ 'content-type': 'text/plain' });
	const xcc = request.headers.get('x-cc');
	const ccs = xcc !== null ? [xcc] : url.searchParams.getAll('cc');
	for (const cc of ccs) {
		if (cc !== 'none') headers.append('cache-control', cc);
	}
	const vary = choice('vary');
	if (vary !== null) headers.set('vary', vary);
	if (choice('cookie') !== null) headers.set('set-cookie', 'seen=1; Path=/');
	const status = Number(choice('status') ?? 200);
	if (url.searchParams.has('guard')) {
		guards++;
		if (request.headers.get('x-scrape-token') !== 'open') return new Response('denied', { status: 401, headers });
		return new Response('guarded', { headers });
	}
	let body = 'context=' + (request.headers.get('x-context') ?? '-') + ' accept=' + (request.headers.get('accept') ?? '-');
	if (url.searchParams.has('full')) body = body.padEnd(512 * 1024, '.');
	if (status === 206) headers.set('content-range', `bytes 0-${body.length - 1}/${body.length}`);
	if (choice('encoding') === 'gzip') {
		headers.set('content-encoding', 'gzip');
		return new Response(gzipSync(body), { status, headers });
	}
	if (choice('stream') !== null) {
		const half = body.length >> 1;
		return new Response(new ReadableStream({
			async start(controller) {
				controller.enqueue(encoder.encode(body.slice(0, half)));
				await new Promise((resolve) => setTimeout(resolve, 50));
				controller.enqueue(encoder.encode(body.slice(half)));
				controller.close();
			}
		}), { status, headers });
	}
	if (choice('hold') !== null) {
		const hold = Number(choice('hold'));
		return new Response(new ReadableStream({
			async start(controller) {
				await new Promise((resolve) => setTimeout(resolve, hold));
				try {
					controller.enqueue(encoder.encode(body));
					controller.close();
				} catch {
					// cancelled while it waited
				}
			}
		}), { status, headers });
	}
	if (choice('after') !== null) {
		headers.set('etag', '"original"');
		headers.set('vary', 'Accept');
		const response = new Response(new ReadableStream({
			pull(controller) {
				response.headers.set('x-kept', 'from-body');
				controller.enqueue(encoder.encode(body));
				controller.close();
				// Let the ready reads finish, then change the application's
				// headers before asynchronous compression can complete.
				process.nextTick(() => {
					response.headers.set('x-added', 'after');
					response.headers.delete('x-kept');
					response.headers.set('etag', '"after"');
					response.headers.set('cache-control', 'private, no-transform');
					response.headers.set('content-type', 'application/octet-stream');
					response.headers.delete('vary');
					response.headers.append('set-cookie', 'after=1; Path=/');
					changes++;
				});
			}
		}, { highWaterMark: 0 }), { status, headers });
		return response;
	}
	if (choice('late') !== null) {
		// A high-water mark of 0 holds the first pull back until the body is
		// read, so the cookie is set after the response was handed over.
		const response = new Response(new ReadableStream({
			pull(controller) {
				response.headers.set('set-cookie', 'late=1; Path=/');
				controller.enqueue(encoder.encode(body));
				controller.close();
			}
		}, { highWaterMark: 0 }), { status, headers });
		return response;
	}
	const response = new Response(body, { status, headers });
	const forge = choice('forge');
	if (forge !== null) Object.defineProperty(response, 'status', { value: Number(forge) });
	return response;
}
