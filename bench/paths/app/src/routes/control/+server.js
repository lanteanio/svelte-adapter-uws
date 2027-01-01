import { json } from '@sveltejs/kit';
import { allocated, memory } from '../../control.js';

/** What the server itself knows about its memory. Called before and after a measurement, never during one. */
export const GET = ({ url }) => json(url.searchParams.has('allocated') ? { allocated: allocated() } : memory());
