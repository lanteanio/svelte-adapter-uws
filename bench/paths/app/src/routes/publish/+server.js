// One message to everybody who reads the topic, from a form action or an API route.
export async function POST({ request, platform }) {
	platform.publish('bench', 'message', await request.json());
	return new Response(null, { status: 204 });
}
