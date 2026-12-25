import { large, SIZE } from '$lib/large.js';

// A body of SIZE bytes: `?kind=whole` in one piece, `chunks` as a stream of two.
// `reused` streams one buffer that the next request fills again, with `?byte=N`.
const shared = new Uint8Array(SIZE);

export function GET({ url }) {
	const headers = { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' };
	const kind = url.searchParams.get('kind');
	if (kind === 'whole') return new Response(large(), { headers });
	const chunks = kind === 'reused'
		? [shared.fill(Number(url.searchParams.get('byte')))]
		: [large().subarray(0, 1000), large().subarray(1000)];
	return new Response(new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		}
	}), { headers });
}

export async function POST({ request }) {
	return new Response(`read ${(await request.arrayBuffer()).byteLength}`);
}
