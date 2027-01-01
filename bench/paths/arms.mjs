// What is compared. The first arm is the one the others are measured against,
// and `again` is the identical control: the same files in another process.

import { fileURLToPath } from 'node:url';

/** The paths that the two lower limits know. */
const bare = /^(static|page|streamed|JSON|POST|TLS|connect|subscribe|resume|echo with ws|echo, |echo with platform|20 messages|100 messages in|publish)(?!.*(from a subscribe|from a timer|Batched))/;
const floor = /^(static|prerendered|page|streamed|JSON|POST|connect and close$|connect, subscribe and close$|echo with ws|echo, b|echo with platform|20 messages in|100 messages in|publish)(?!.*(connection each|from a request|from a subscribe|from a timer|Batched|sendCoalesced))/;

/** @type {any[]} */
export const arms = [
	{ name: 'uws-old', adapter: 'svelte-adapter-uws', packages: { 'svelte-adapter-uws': '0.5.13', esbuild: '0.28.2' } },
	{ name: 'uws', adapter: 'svelte-adapter-uws', packages: { 'svelte-adapter-uws': '0.6.0' } },
	{ name: 'again', adapter: 'svelte-adapter-uws', packages: {}, again: 'uws' },
	{ name: 'ws', adapter: 'svelte-adapter-ws', packages: { 'svelte-adapter-ws': '0.6.0' } },
	{ name: 'bunserve', adapter: 'svelte-adapter-bunserve', packages: { 'svelte-adapter-bunserve': '0.6.0' } },
	// Two lower limits: uWebSockets.js and SvelteKit without an adapter, and a
	// C program that copies the same bytes with one system call for each
	// receiver and turn.
	{ name: 'bare', adapter: 'svelte-adapter-uws', packages: {}, again: 'uws', entry: fileURLToPath(new URL('bare.mjs', import.meta.url)), can: (one) => bare.test(one.name) && !one.deflate },
	{ name: 'floor', adapter: '', packages: {}, program: 'floor', like: 'uws', can: (one) => floor.test(one.name) && !one.tls && !one.deflate }
];
