import { it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(new URL('./vite-runner-hmr.mjs', import.meta.url));

async function run(args, env = {}) {
	const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'uws-hmr-parent-'));
	try {
		await promisify(execFile)(process.execPath, ['--test', ...args, script], {
			timeout: 120_000, env: { ...process.env, ...env, UWS_HMR_TEST_ROOT: fixtureRoot }
		});
	} catch (error) {
		throw new Error(`${error.stdout || ''}\n${error.stderr || ''}`, { cause: error });
	} finally {
		await rm(fixtureRoot, { recursive: true, force: true });
	}
}

it('keeps the real SSR runner shared across HTTP and WebSocket reloads', () => run([]), 125_000);

// The update coordinator chain against the Vite majors the fixtures install,
// next to the root's own.
const fixtureVites = [['6', 'fixture'], ['8', 'fixtures/kit3']].map(([major, dir]) =>
	[major, fileURLToPath(new URL(`./${dir}/node_modules/vite/dist/node/index.js`, import.meta.url))]);
it.each(fixtureVites)('chains assigned update coordinators on Vite %s', (_major, entry) => {
	if (!existsSync(entry)) throw new Error('The fixture install is missing: ' + entry);
	return run(['--test-name-pattern=coordinators other plugins'], { VITE_HMR_ENTRY: pathToFileURL(entry).href });
}, 125_000);
