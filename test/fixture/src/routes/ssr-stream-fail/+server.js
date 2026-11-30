// A response whose body source fails after several chunks have streamed. The
// headers and early chunks are on the wire under the app's own status, so no
// error response is possible any more - the runtime must abort the exchange
// rather than end it cleanly, because a clean EOF on a partial body reads as
// a complete response.
const encoder = new TextEncoder();

export function GET() {
	let sent = 0;
	const body = new ReadableStream({
		async pull(controller) {
			if (sent < 3) {
				controller.enqueue(encoder.encode(`chunk-${sent}:${'x'.repeat(1024)}\n`));
				sent += 1;
				return;
			}
			// The delay keeps the failure mid-stream under any pumping
			// strategy: an eager pipe that drains the source ahead of the
			// client-facing writes, or the read that holds an uncredentialed
			// GET's body back while its reads are ready, would otherwise
			// surface the error before the first chunk leaves, turning this
			// into a pre-body failure (ssr-first-chunk-fail covers that half).
			await new Promise((resolve) => setTimeout(resolve, 150));
			controller.error(new Error('ssr mid-stream probe fault'));
		}
	});
	return new Response(body, {
		headers: {
			'content-type': 'text/plain',
			'cache-control': 'no-store'
		}
	});
}
