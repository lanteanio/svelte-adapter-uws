import { json } from '@sveltejs/kit';

export const GET = () => json({ ok: true, items: [1, 2, 3], name: 'answer' });
