// One 32 MiB buffer shared by every request, enqueued whole as the body's only
// chunk, the way an endpoint serves a cached file it holds in memory. A Response
// built from a buffer copies it per request; a stream that enqueues it does not.
// `?declare=1` adds the Content-Length a file route sends.
const SIZE = 32 * 1024 * 1024;
const shared = new Uint8Array(SIZE);
for (let i = 0; i < SIZE; i += 997) shared[i] = (i / 997) & 255;

export function GET({ url }) {
	const headers = { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' };
	if (url.searchParams.has('declare')) headers['content-length'] = String(SIZE);
	return new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(shared);
			controller.close();
		}
	}), { headers });
}
export const POST = GET;
