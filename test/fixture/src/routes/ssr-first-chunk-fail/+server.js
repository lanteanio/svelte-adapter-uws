// A response whose body source fails before its first byte exists. The
// runtime has written nothing yet, so this failure can and must be answered
// with a real error response carrying the request id.
export function GET() {
	const body = new ReadableStream({
		start(controller) {
			controller.error(Object.assign(new Error('ssr pre-body probe fault'), {
				privateMarker: 'fixture-ssr-property', stack: 'fixture-ssr-stack'
			}));
		}
	});
	// An uncredentialed GET meets the failure in the read that holds its body
	// back, a credentialed one in the write path's own first read; both are
	// before any byte moved, so both are answered with the error response.
	return new Response(body, {
		headers: {
			'content-type': 'text/plain',
			'cache-control': 'no-store'
		}
	});
}
