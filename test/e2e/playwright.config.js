import { defineConfig } from '@playwright/test';
import { DEV_PORT, PROD_PORT } from './ports.js';

// E2E_BROWSER picks the browser. Edge is Chromium under another name, so
// Playwright takes it as a channel.
const BROWSERS = {
	chromium: { browserName: 'chromium' },
	// Muted, because the tests run on desktops too.
	firefox: { browserName: 'firefox', launchOptions: { firefoxUserPrefs: { 'media.volume_scale': '0.0' } } },
	webkit: { browserName: 'webkit' },
	msedge: { browserName: 'chromium', channel: 'msedge' }
};
const browser = process.env.E2E_BROWSER || 'chromium';
if (!Object.hasOwn(BROWSERS, browser)) {
	throw new Error(`E2E_BROWSER must be one of ${Object.keys(BROWSERS).join(', ')}, got "${browser}"`);
}

// WPE WebKit can crash in its Skia GPU worker while painting an
// OffscreenCanvas on headless Linux. Use its CPU renderer there.
if (browser === 'webkit' && process.platform === 'linux') {
	process.env.WEBKIT_SKIA_ENABLE_CPU_RENDERING ??= '1';
}

export default defineConfig({
	testDir: '.',
	timeout: 30000,
	retries: 0,
	workers: 1,
	globalSetup: './global-setup.js',
	globalTeardown: './global-teardown.js',
	use: {
		headless: true,
		...BROWSERS[browser]
	},
	projects: [
		{
			name: 'dev',
			testMatch: ['dev.spec.js', 'cursor-worker.spec.js', 'cursor-scene.spec.js', 'smooth.spec.js', 'exclude.spec.js', 'game-json-form.spec.js'],
			use: { baseURL: `http://127.0.0.1:${DEV_PORT}` }
		},
		{
			name: 'prod',
			testMatch: ['prod.spec.js', 'connection-lifecycle.spec.js', 'cursor-worker.spec.js', 'cursor-scene.spec.js', 'smooth.spec.js', 'exclude.spec.js', 'game-json-form.spec.js'],
			use: { baseURL: `http://127.0.0.1:${PROD_PORT}` }
		},
		{
			// Owns its two at-capacity servers (built from the waiting fixture
			// variants in its beforeAll), so it runs once rather than per
			// dev/prod server - the surfaces under test are the adapter's own
			// holding and refusal pages, identical on both.
			name: 'waiting',
			testMatch: ['waiting-room.spec.js']
		},
		{
			// Builds its variant too: the dev server never opens a connection
			// from the HTML, and the default variant has authenticate().
			name: 'early',
			testMatch: ['early-connection.spec.js']
		}
	]
});
