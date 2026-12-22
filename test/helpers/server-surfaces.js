// One boot per surface an application meets the platform on, for suites that
// pin the same behaviour on all of them: [name, boot] pairs for `it.each`.
//
// `boot(handler, variant, egress)` resolves to { platform, wsUrl, stop }. The
// built server runs a fixture build (the default one unless `variant` names
// another) with its own handler, so `handler` applies to createTestServer and
// Vite dev only. `egress` arms the publish ceilings on every surface.

import { hasUWS, startRealRuntime } from './real-runtime.js';
import { bootViteDev } from './vite-dev.js';
import { variantOut } from '../fixture/variants.js';

async function bootBuilt(_handler, variant = 'default', egress) {
	const runtime = await startRealRuntime({ variant });
	const path = (file) => new URL('../fixture/' + variantOut(variant) + '/handler/' + file, import.meta.url).href;
	try {
		const { platform } = await import(path('platform.js'));
		const { deliveryAuthorization } = await import(path('delivery-authorization.js'));
		const { configureEgress } = await import(path('egress-budget.js'));
		if (egress) configureEgress(egress);
		return {
			platform,
			wsUrl: runtime.wsUrl,
			async stop() {
				if (egress) configureEgress();
				deliveryAuthorization.reset();
				await runtime.stop();
			}
		};
	} catch (error) {
		await runtime.stop();
		throw error;
	}
}

export const serverSurfaces = [
	...(hasUWS ? [
		['built production', bootBuilt],
		['createTestServer', async (handler = {}, _variant, egress) => {
			const { createTestServer } = await import('../../src/testing.js');
			const instance = await createTestServer({ handler, egress });
			return { platform: instance.platform, wsUrl: instance.wsUrl, stop: () => instance.close() };
		}]
	] : []),
	['Vite dev', async (handler = {}, _variant, egress) => {
		const started = Promise.withResolvers();
		const dev = await bootViteDev({
			pluginOptions: { allowedOrigins: '*', egress },
			handler: { ...handler, init(context) { started.resolve(context.platform); } }
		});
		return {
			platform: await started.promise,
			wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws',
			stop: () => dev.close()
		};
	}]
];
