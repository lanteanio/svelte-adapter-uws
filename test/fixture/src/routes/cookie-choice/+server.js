export function GET({ cookies, url }) {
	const name = url.searchParams.get('name') || 'sample_choice';
	return new Response(cookies.get(name));
}
