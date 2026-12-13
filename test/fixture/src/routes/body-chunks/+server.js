let cancelled = 0;
let renders = 0;
const text = 'Grüße '.repeat(400);
const textBytes = new TextEncoder().encode(text).byteLength;
const bytes = Uint8Array.of(17, 34, 51, 68, 85, 102, 119, 136);

async function render(url) {
	const shape = url.searchParams.get('shape') || 'bytes';
	if (shape === 'stats') return Response.json({ cancelled, renders });
	renders++;
	if (url.searchParams.has('defer')) await new Promise(resolve => setTimeout(resolve, 30));
	if (shape === 'invalid-metadata') {
		const response = new Response(bytes, { headers: { 'x-invalid-metadata': 'must-not-escape' } });
		Object.defineProperties(response, {
			status: { value: Number(url.searchParams.get('status')) },
			statusText: { value: url.searchParams.get('statusText') ?? '' }
		});
		return response;
	}
	if (shape === 'declared-prefix') {
		return new Response(new ReadableStream({ start(controller) {
			controller.enqueue(bytes);
			controller.enqueue(bytes);
			controller.close();
		} }), { headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.byteLength) } });
	}
	if (shape === 'large') {
		// Every chunk is ready, so only the sharing cap stops the read that
		// holds an uncredentialed GET's body back.
		let sent = 0;
		return new Response(new ReadableStream({
			pull(controller) {
				if (sent++ < 40) controller.enqueue('ü'.repeat(8192));
				else controller.close();
			}
		}), { headers: { 'content-type': 'text/plain' } });
	}
	if (shape === 'number' || shape === 'object') {
		let timer;
		return new Response(new ReadableStream({
			start(controller) {
				controller.enqueue(shape === 'number' ? 42 : {});
				timer = setTimeout(() => controller.close(), 400);
			},
			cancel() { clearTimeout(timer); cancelled++; }
		}));
	}
	if (shape === 'ready') {
		// `count` chunks of `size` bytes, each there when it is read; then the
		// end, a refused value (`end=bad`) or nothing more (`end=open`).
		const count = Number(url.searchParams.get('count'));
		const size = Number(url.searchParams.get('size'));
		let sent = 0;
		return new Response(new ReadableStream({
			pull(controller) {
				if (sent < count) controller.enqueue(new Uint8Array(size).fill(97 + sent++ % 26));
				else if (url.searchParams.get('end') === 'bad') controller.enqueue(42);
				else if (url.searchParams.get('end') !== 'open') controller.close();
			},
			cancel() { cancelled++; }
		}), { headers: { 'content-type': url.searchParams.get('type') ?? 'text/plain' } });
	}
	if (shape === 'fail-after') {
		// Two ready chunks, then a value the writer refuses, all in one turn: the
		// stream fails after its headers and a prefix went out. An event stream
		// is the one body that is not read ahead.
		return new Response(new ReadableStream({
			start(controller) {
				controller.enqueue(bytes);
				controller.enqueue(bytes);
				controller.enqueue(42);
				controller.close();
			}
		}), { headers: { 'content-type': 'text/event-stream' } });
	}
	if (shape === 'number-only' || shape === 'null-only') {
		// The refused value is the whole body: enqueued and closed in one turn.
		return new Response(new ReadableStream({
			start(controller) {
				controller.enqueue(shape === 'number-only' ? 42 : null);
				controller.close();
			}
		}), { headers: { 'content-type': 'text/plain' } });
	}
	const values = shape === 'string' ? [text]
		: shape === 'pieces' ? [text.slice(0, 600), text.slice(600, 1200), text.slice(1200, 1800), text.slice(1800)]
		: shape === 'buffer' ? [bytes.buffer]
			: shape === 'views' ? [new DataView(bytes.buffer, 1, 3), new Uint16Array(bytes.buffer, 4, 2)]
				: [bytes];
	const headers = { 'content-type': shape === 'string' || shape === 'pieces' ? 'text/plain; charset=utf-8' : 'application/octet-stream' };
	// `?partial=1` answers the whole text as a 206 with its Content-Range.
	const partial = url.searchParams.has('partial');
	if (partial) headers['content-range'] = `bytes 0-${textBytes - 1}/${textBytes}`;
	return new Response(new ReadableStream({
		start(controller) {
			for (const value of values) controller.enqueue(value);
			controller.close();
		}
	}), { status: partial ? 206 : 200, headers });
}
// `?public=1` marks any shape public, so concurrent anonymous requests for it
// may share one render.
export async function GET({ url }) {
	const response = await render(url);
	if (url.searchParams.has('public')) response.headers.set('cache-control', 'public');
	return response;
}
export const POST = GET;
