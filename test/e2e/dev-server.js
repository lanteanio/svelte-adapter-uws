// Starts the Vite dev server programmatically.
// Exits cleanly when stdin closes (Playwright teardown), ensuring V8 coverage is flushed.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_VARIANTS } from '../fixture/variants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(__dirname, '../fixture');
// Port arrives as argv[2] from global-setup. Fallback E2E_DEV_PORT lets you
// run this script standalone (e.g. `node test/e2e/dev-server.js` with the
// env var set) without re-hardcoding a number that might collide with
// Windows Hyper-V port reservations.
const port = parseInt(process.argv[2] || process.env.E2E_DEV_PORT || '0', 10);
if (!port) {
	console.error('dev-server: pass a port via argv[2] or E2E_DEV_PORT env');
	process.exit(1);
}

// The fixture is shared with the production builds and can contain many
// generated variants after the unit suite. Those outputs are not HMR inputs.
const buildDirectories = new Set(['.svelte-kit-fixture', ...Object.values(FIXTURE_VARIANTS).map(variant => variant.out)]);

process.send?.({ browserStage: 'importing Vite' });
const { createServer } = await import('vite');
process.send?.({ browserStage: 'creating the Vite server' });
const server = await createServer({
	configFile: path.join(fixtureDir, 'vite.config.js'),
	root: fixtureDir,
	server: {
		host: '127.0.0.1',
		port,
		strictPort: true,
		watch: { ignored: file => buildDirectories.has(path.relative(fixtureDir, file).split(path.sep)[0]) }
	}
});
process.send?.({ browserStage: 'binding the Vite listener' });
await server.listen();
server.printUrls();

process.stdin.resume();
process.stdin.on('end', async () => {
	await server.close();
	process.exit(0);
});
process.send?.({ browserStage: 'ready' });
