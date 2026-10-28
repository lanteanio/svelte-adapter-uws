export async function GET({ request }) {
	const upstream = await fetch(new URL('/report', process.env.REPORT_ORIGIN), {
		signal: request.signal
	});
	const headers = new Headers(upstream.headers);
	headers.delete('content-encoding');
	headers.delete('content-length');
	return new Response(upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers
	});
}
