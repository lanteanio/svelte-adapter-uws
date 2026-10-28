import { gzipSync } from 'node:zlib';

export function GET() {
	const body = gzipSync('report bytes '.repeat(256));
	return new Response(body, { headers: {
		'content-type': 'text/plain',
		'content-encoding': 'gzip',
		'content-length': String(body.byteLength)
	} });
}
