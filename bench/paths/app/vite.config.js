import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// One app for every adapter and every version of it. BUILD names the
// WebSocket handler file and the options that go with it.
const name = process.env.ADAPTER ?? 'svelte-adapter-uws';
const build = process.env.BUILD ?? 'plain';
const { default: adapter } = await import(name);
const { default: websocket } = await import(name + '/vite');

export default defineConfig({
	plugins: [
		sveltekit({
			adapter: adapter({
				out: process.env.OUT ?? 'build-' + build,
				websocket: {
					handler: `src/ws.${build === 'deflate' ? 'plain' : build}.js`,
					// All connections come from one address.
					upgradeRateLimit: 0,
					// The plain handler has no subscribe hook that could decide.
					authorizeWireSubscribe: false,
					compression: build === 'deflate',
					allowSystemTopicSubscribe: build === 'plugins' || build === 'wire'
				}
			})
		}),
		websocket()
	]
});
