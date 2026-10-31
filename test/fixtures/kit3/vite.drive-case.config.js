import { writeFileSync } from 'node:fs';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import adapter from 'svelte-adapter-uws';
import uws from 'svelte-adapter-uws/vite';

// The handler is named on the plugin, so the plugin discovers it under the
// root it resolves rather than taking the adapter's working-directory path.
// The root Vite resolved is recorded so the caller can check that the build
// ran with a root spelled differently from the working directory.
export default defineConfig({
	plugins: [
		sveltekit({ adapter: adapter({ out: 'build-drive-case', websocket: { metrics: './src/metrics.js' } }) }),
		uws({ handler: './src/socket.js' }),
		{
			name: 'record-resolved-root',
			configResolved(config) {
				if (process.env.DRIVE_CASE_RECORD) writeFileSync(process.env.DRIVE_CASE_RECORD, JSON.stringify({ cwd: process.cwd(), root: config.root }));
			}
		}
	]
});
