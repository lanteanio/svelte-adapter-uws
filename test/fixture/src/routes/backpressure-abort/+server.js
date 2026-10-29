const chunk = new Uint8Array(64 * 1024).fill(0x62);
let produced = 0;
let cancelled = false;
let activeBody;

export function GET({ url }) {
	if (url.searchParams.has('stats')) return Response.json({ produced, cancelled, locked: activeBody?.locked ?? false });
	produced = 0;
	cancelled = false;
	activeBody = new ReadableStream({
		pull(controller) {
			if (produced === 64 * 1024 * 1024) controller.close();
			else { produced += chunk.byteLength; controller.enqueue(chunk); }
		},
		cancel() { cancelled = true; }
	});
	return new Response(activeBody, { headers: { 'content-type': 'application/octet-stream', vary: 'accept-language' } });
}

export const POST = GET;
