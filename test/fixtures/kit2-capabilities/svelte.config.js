import { writeFileSync } from 'node:fs';
import adapter from '../../../src/index.js';

const delegated = adapter({ websocket: { handler: './src/hooks.ws.js' } });
export default {
	kit: {
		experimental: { instrumentation: { server: true } },
		adapter: {
			...delegated,
			async adapt(builder) {
				// An additive builder capability does not change configuration
				// shape or supply an instrumentation initializer.
				const compatible = Object.create(builder);
				compatible.generateServerInstance = file => writeFileSync(file, [
					"import { Server } from './index.js';",
					`const manifest = ${builder.generateManifest({ relativePath: './' })};`,
					'export const server = new Server(manifest);'
				].join('\n'));
				compatible.createInstrumentationInitializer = undefined;
				await delegated.adapt(compatible);
			}
		}
	}
};
