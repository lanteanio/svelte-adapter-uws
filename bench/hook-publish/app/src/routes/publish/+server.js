export async function POST({ request, platform }) {
	platform.publish('bench', 'tick', await request.json());
	return new Response(null, { status: 204 });
}
