import { json } from '@sveltejs/kit';

export const prerender = false;

export const GET = () => json(globalThis.__earlySockets ?? null);

export function POST({ platform }) {
	platform.publish('early-news', 'news', 'hello');
	return new Response(null, { status: 204 });
}
