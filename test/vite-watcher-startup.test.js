import { it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(new URL('./vite-watcher-startup.mjs', import.meta.url));
const versions = [['7', null], ['5', 'fixtures/svelte4'], ['6', 'fixture'], ['8', 'fixtures/kit3']];
it.each(versions)('reconciles startup saves and keeps one HTTP/WS graph on Vite %s', async (major, directory) => {
	const env = { ...process.env, VITE_WATCHER_ENTRY: 'vite7', EXPECTED_VITE_MAJOR: major };
	if (directory) {
		const entry = fileURLToPath(new URL('./' + directory + '/node_modules/vite/dist/node/index.js', import.meta.url));
		if (!existsSync(entry)) throw new Error('The fixture install is missing: ' + entry);
		env.VITE_WATCHER_ENTRY = pathToFileURL(entry).href;
	}
	try {
		await promisify(execFile)(process.execPath, ['--test', script], { timeout: 120_000, windowsHide: true, env });
	} catch (error) {
		throw new Error((error.stdout || '') + '\n' + (error.stderr || ''), { cause: error });
	}
}, 125_000);
