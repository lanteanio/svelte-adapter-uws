import { createHash } from 'node:crypto';

// Reads the whole request body, then reports what arrived.
export async function POST({ request }) {
	const body = new Uint8Array(await request.arrayBuffer());
	return Response.json({ bytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex') });
}
