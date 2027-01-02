import { dirname } from 'node:path';
import adapter from 'svelte-adapter-uws';
import { FIXTURE_VARIANTS, fixtureKitOutDir } from './variants.js';

// Which build-time adapter configuration to produce. Unset means the default
// variant, so a plain `vite build` here keeps behaving exactly as before.
const name = process.env.FIXTURE_VARIANT || 'default';
const variant = FIXTURE_VARIANTS[name];
if (!variant) {
	throw new Error(`unknown FIXTURE_VARIANT "${name}" (have: ${Object.keys(FIXTURE_VARIANTS).join(', ')})`);
}

// The `consolidated` variant exists to prove the CURRENT `sv create` path,
// where the adapter is passed to `sveltekit(...)` in vite.config.js and this
// file is ignored entirely. Configuring the adapter here as well would make
// that proof vacuous: deleting the consolidated wiring would silently fall back
// to this sidecar, which computes the identical adapter with the identical out
// directory, and the canary would stay green while testing the legacy path.
//
// So this file DECLINES to configure the adapter for that variant. If the
// consolidated wiring is ever removed, the build falls through to adapter-auto
// and produces no runnable `build-consolidated/index.js` - which is exactly the
// failure a current `sv` user hits, and exactly what the canary must catch.
const isConsolidated = variant.configStyle === 'consolidated';
const browserOut = process.env.FIXTURE_TEST_BUILD === 'browser' ? process.env.FIXTURE_BROWSER_OUT : undefined;

export default {
	kit: isConsolidated ? {} : {
		outDir: browserOut ? `${dirname(browserOut)}/kit-${name}` : fixtureKitOutDir(name),
		paths: { base: variant.base ?? '' },
		alias: variant.kitAlias,
		...(variant.csp ? { csp: variant.csp } : {}),
		...(variant.vitePlugin === false ? { files: { hooks: { server: 'src/hooks.prerender' } } } : {}),
		adapter: adapter({
			out: browserOut || variant.out,
			healthCheckPath: variant.healthCheckPath,
			readinessCheckPath: variant.readinessCheckPath,
			envPrefix: variant.envPrefix,
			tracing: variant.tracing,
			trustTraceparent: variant.trustTraceparent,
			precompress: variant.precompress,
			staticDotfiles: variant.staticDotfiles,
			staticLastModified: variant.staticLastModified,
			staticHeaders: variant.staticHeaders,
			bodyLimits: variant.bodyLimits,
			warmup: variant.warmup,
			websocket: variant.handler
				? { ...variant.websocket, handler: variant.handler }
				: variant.websocket
		})
	}
};
