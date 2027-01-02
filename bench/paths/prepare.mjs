// Installs every arm in a folder of its own and builds the app there.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** @param {number} bytes */
function prose(bytes) {
	let text = '';
	for (let i = 0; text.length < bytes; i++) text += `${String(i).padStart(5, '0')} The quick brown fox jumps over the lazy dog ${((i * 2654435761) >>> 0).toString(36)}\n`;
	return text.slice(0, bytes - 1) + '\n';
}

/** One name for the content of all files in a folder. @param {string} folder @returns {string} */
const fingerprint = (folder) => createHash('sha256').update(readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort()
	.map((file) => file.slice(folder.length) + readFileSync(file, 'base64')).join('\n')).digest('hex');

/** Bytes of all files in a folder. @param {string} folder @returns {number} */
export const size = (folder) => existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).reduce((sum, entry) => {
	const file = path.join(folder, entry.name);
	return sum + (entry.isDirectory() ? size(file) : statSync(file).size);
}, 0) : 0;

/**
 * @param {{ arms: any[], builds: string[], paths: any[], app: string, work: string, node: string }} options
 * @returns {void}
 */
export function prepare({ arms, builds, paths, app, work, node }) {
	mkdirSync(work, { recursive: true });
	if (!existsSync(path.join(work, 'key.pem'))) {
		execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '3650', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', path.join(work, 'key.pem'), '-out', path.join(work, 'cert.pem')], { stdio: 'ignore' });
	}
	for (const arm of arms) {
		if (arm.again !== undefined) continue;
		const folder = path.join(work, arm.name);
		cpSync(app, folder, { recursive: true, filter: (file) => !/node_modules|\.svelte-kit|[\\/]build-/.test(file.slice(app.length)) });
		for (const file of readdirSync(path.join(folder, 'src')).filter((name) => name.endsWith('.js'))) {
			const target = path.join(folder, 'src', file);
			writeFileSync(target, readFileSync(target, 'utf8').replaceAll("from 'adapter/", `from '${arm.adapter}/`));
		}
		mkdirSync(path.join(folder, 'static'), { recursive: true });
		for (const [name, bytes] of /** @type {Array<[string, number]>} */ ([['1k.txt', 1024], ['10k.txt', 10_240], ['1m.txt', 1_048_576]])) writeFileSync(path.join(folder, 'static', name), prose(bytes));
		const manifest = JSON.parse(readFileSync(path.join(app, 'package.json'), 'utf8'));
		manifest.dependencies = { ...manifest.dependencies, ...arm.packages };
		const text = JSON.stringify(manifest, null, '\t') + '\n', marker = path.join(folder, 'installed.json');
		writeFileSync(path.join(folder, 'package.json'), text);
		if (!existsSync(marker) || readFileSync(marker, 'utf8') !== text) {
			console.log('Installing ' + arm.name);
			execFileSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel', 'error'], { cwd: folder, stdio: 'inherit' });
			writeFileSync(marker, text);
		}
		for (const build of builds) {
			if (paths.every((one) => (one.build ?? 'plain') !== build || one.without?.includes(arm.name))) continue;
			const record = path.join(folder, `built-${build}.json`), from = fingerprint(path.join(folder, 'src')) + readFileSync(path.join(folder, 'vite.config.js'), 'utf8').length + text;
			if (existsSync(record) && JSON.parse(readFileSync(record, 'utf8')).from === from) continue;
			const begun = performance.now();
			execFileSync(node, ['node_modules/vite/bin/vite.js', 'build'], { cwd: folder, env: { ...process.env, ADAPTER: arm.adapter, BUILD: build, OUT: 'build-' + build, NODE_ENV: 'production' }, stdio: ['ignore', 'ignore', 'inherit'] });
			const facts = { seconds: +((performance.now() - begun) / 1e3).toFixed(1), server: size(path.join(folder, 'build-' + build)), browser: size(path.join(folder, 'build-' + build, 'client')) };
			writeFileSync(record, JSON.stringify({ ...facts, from }));
			console.log(`Built ${arm.name} ${build}`, facts);
		}
	}
}
