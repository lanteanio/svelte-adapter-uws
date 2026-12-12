// Shares the production body-limit fixture with the dev origin probe.
export async function authenticate({ request, headers }) {
	if (headers['x-auth-echo'] === '1') return Response.json({ requestUrl: request.url });
	await request.arrayBuffer();
	return new Response(null, { status: 204 });
}

export function upgrade() {
	return {};
}
