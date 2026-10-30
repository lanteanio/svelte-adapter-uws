// One 32 MiB buffer shared by every request, enqueued whole as the body's only
// chunk, the way an endpoint serves a cached file it holds in memory. A Response
// built from a buffer copies it per request; a stream that enqueues it does not.
// `?declare=1` adds the Content-Length a file route sends. `?detach=1` enqueues
// a buffer of its own instead and transfers it away 100 ms later, the way a
// producer that recycles its buffers would.
const SIZE = 32 * 1024 * 1024;
const shared = new Uint8Array(SIZE);
for (let i = 0; i < SIZE; i += 997) shared[i] = (i / 997) & 255;

export function GET({ url }) {
	const headers = { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' };
	if (url.searchParams.has('declare')) headers['content-length'] = String(SIZE);
	const chunk = url.searchParams.has('detach') ? shared.slice() : shared;
	if (chunk !== shared) setTimeout(() => chunk.buffer.transfer(), 100);
	return new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(chunk);
			controller.close();
		}
	}), { headers });
}
export const POST = GET;
