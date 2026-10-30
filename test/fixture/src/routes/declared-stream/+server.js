// A streamed body that declares its Content-Length, the shape of a file
// download. `?chunks=N` chunks of `?size=` bytes (64 KiB by default) go out a
// few milliseconds apart, so the body streams instead of arriving in one read;
// chunk i is filled with the byte i & 255. `?declare=N` declares N chunks'
// worth, so a declaration above or below `chunks` gives a body that ends short
// of its length or runs past it.
export function GET({ url }) {
	const size = Number(url.searchParams.get('size') ?? 64 * 1024);
	const chunks = Number(url.searchParams.get('chunks') ?? 3);
	const declared = Number(url.searchParams.get('declare') ?? chunks) * size;
	let i = 0;
	return new Response(new ReadableStream({
		async pull(controller) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 5));
			if (i < chunks) controller.enqueue(new Uint8Array(size).fill(i++ & 255));
			else controller.close();
		}
	}), { headers: { 'content-type': 'application/octet-stream', 'content-length': String(declared) } });
}
export const POST = GET;
