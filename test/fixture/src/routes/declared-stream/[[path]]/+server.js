// A body that declares its Content-Length, the shape of a file download.
// `?chunks=N` chunks of `?size=` bytes (64 KiB by default) go out a few
// milliseconds apart, so the body streams instead of arriving in one read;
// chunk i is filled with the byte i & 255. `?declare=N` declares N chunks'
// worth, so a declaration above or below `chunks` gives a body that ends short
// of its length or runs past it; `?length=N` declares N bytes. `?ready=1` enqueues every chunk at once, so
// the body is in hand before the head is written (one chunk, or several the
// leader of a public target buffers whole). `?public=1` marks it public. `?te=1` adds a Transfer-Encoding beside the
// length. `?detach=1` transfers each chunk's buffer away 100 ms after it was
// enqueued, the way a producer that recycles buffers would. `?detach=tail`
// transfers the last chunk at EOF. `?wait=N` waits N ms before the last chunk.
// `?reuse=1` hands over one buffer for every chunk. `?held=N` ends the body N ms
// after the first chunk the client held up. `?burst=1` leaves the milliseconds
// between the chunks out. Any path under
// /declared-stream serves the same body, so a case can use a route path of its
// own.
export function GET({ url }) {
	const size = Number(url.searchParams.get('size') ?? 64 * 1024);
	const chunks = Number(url.searchParams.get('chunks') ?? 3);
	const declared = url.searchParams.has('length') ? Number(url.searchParams.get('length')) : Number(url.searchParams.get('declare') ?? chunks) * size;
	const detach = url.searchParams.get('detach');
	const wait = Number(url.searchParams.get('wait') ?? 5);
	const reused = url.searchParams.has('reuse') ? new Uint8Array(size) : null;
	let tail = null;
	const chunk = (i) => {
		const bytes = (reused ?? new Uint8Array(size)).fill(i & 255);
		if (detach === 'tail' && i + 1 === chunks) tail = bytes;
		else if (detach === '1') setTimeout(() => bytes.buffer.transfer(), 100);
		return bytes;
	};
	const headers = { 'content-type': 'application/octet-stream', 'content-length': String(declared) };
	if (url.searchParams.has('te')) headers['transfer-encoding'] = 'chunked';
	if (url.searchParams.has('public')) headers['cache-control'] = 'public';
	if (url.searchParams.has('ready')) {
		return new Response(new ReadableStream({
			start(controller) {
				for (let i = 0; i < chunks; i++) controller.enqueue(chunk(i));
				controller.close();
			}
		}), { headers });
	}
	const held = Number(url.searchParams.get('held'));
	const burst = url.searchParams.has('burst');
	let last = Infinity;
	let i = 0;
	return new Response(new ReadableStream({
		async pull(controller) {
			if (held > 0 && performance.now() - last > 300) {
				await new Promise((resolve) => setTimeout(resolve, held));
				controller.close();
				return;
			}
			if (i > 0 && !held && (!burst || i + 1 === chunks)) await new Promise((resolve) => setTimeout(resolve, i + 1 === chunks ? wait : 5));
			if (i < chunks) controller.enqueue(chunk(i++));
			else {
				tail?.buffer.transfer();
				controller.close();
			}
			last = performance.now();
		}
	}, { highWaterMark: held > 0 ? 0 : 1 }), { headers });
}
export const POST = GET;
