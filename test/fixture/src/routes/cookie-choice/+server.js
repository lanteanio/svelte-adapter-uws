export function GET({ cookies }) {
	return new Response(cookies.get('sample_choice'));
}
