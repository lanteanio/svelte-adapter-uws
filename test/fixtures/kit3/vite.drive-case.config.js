import { writeFileSync } from 'node:fs';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import adapter from 'svelte-adapter-uws';
import uws from 'svelte-adapter-uws/vite';

// The handler is either named on the plugin or auto-discovered (with
// DRIVE_CASE_DISCOVER set); both resolve under the root the plugin discovers
// from, rather than taking the adapter's working-directory path.
// Set the Vite root's drive spelling explicitly for the case probe. Some
// Vite versions and Windows environments otherwise preserve the lower-case
// working-directory spelling, so the build would exercise only one spelling.
export default defineConfig({
	root: process.env.DRIVE_CASE_RECORD ? process.cwd().replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : undefined,
	plugins: [
		sveltekit({ adapter: adapter({ out: 'build-drive-case', websocket: { metrics: './src/metrics.js' } }) }),
		uws(process.env.DRIVE_CASE_DISCOVER ? {} : { handler: './src/socket.js' }),
		{
			name: 'record-resolved-root',
			configResolved(config) {
				if (process.env.DRIVE_CASE_RECORD) writeFileSync(process.env.DRIVE_CASE_RECORD, JSON.stringify({ cwd: process.cwd(), root: config.root }));
			}
		}
	]
});
