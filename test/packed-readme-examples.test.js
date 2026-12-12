import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyExamples, loadSources } from '../scripts/check-doc-code.js';
import { packageFiles } from '../scripts/check-links.js';
import { runNpm } from './helpers/run-npm.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const sources = loadSources();
const { blocks, errors } = classifyExamples(sources);
if (errors.length) throw new Error(errors.join('\n'));
const executed = blocks.filter(block => block.classification === 'executed');

function fencedSnippet(marker) {
	const matches = executed.filter(block => block.content.includes(marker));
	if (matches.length !== 1) throw new Error('Expected one executable documentation snippet: ' + marker);
	return matches[0].content;
}

describe('packed README examples', () => {
	let temp;
	let consumer;
	/** @type {string[]} */
	let files;

	beforeAll(() => {
		temp = mkdtempSync(path.join(tmpdir(), 'adapter-uws-readme-'));
		const packArgs = ['pack', '--json', '--pack-destination', temp];
		const packed = JSON.parse(runNpm(packArgs, {
			cwd: root,
			encoding: 'utf8',
			timeout: 120000
		}));
		const tarball = path.join(temp, packed[0].filename);
		expect(existsSync(tarball)).toBe(true);

		consumer = path.join(temp, 'consumer');
		const installed = path.join(consumer, 'node_modules', 'svelte-adapter-uws');
		mkdirSync(installed, { recursive: true });
		// Git Bash's GNU tar interprets a Windows drive letter as a remote host.
		const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
		execFileSync(tar, [
			'-xzf', tarball, '-C', installed, '--strip-components=1'
		], { encoding: 'utf8', timeout: 120000 });
		const workflow = readFileSync(path.join(root, '.github/workflows/cross-repo-heads.yml'), 'utf8');
		const heads = new Set(workflow.match(/[a-f0-9]{40}/g));
		files = packed[0].files.map(({ path }) => path);
		expect(files).toContain('docs/compatibility.v2.csv');
		expect(files.some(file => file.startsWith('docs/qualification/') || file === 'docs/train-records.json')).toBe(false);
		for (const file of files) {
			const content = readFileSync(path.join(installed, file), 'utf8');
			for (const sha of content.match(/[a-f0-9]{40}/g) ?? []) expect(heads.has(sha), file).toBe(false);
		}
		for (const [document, source] of Object.entries(sources)) {
			expect(readFileSync(path.join(installed, document), 'utf8').replace(/\r\n/g, '\n'), document).toBe(source.replace(/\r\n/g, '\n'));
		}
		writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({
			name: 'readme-consumer',
			private: true,
			type: 'module'
		}));

		// A real `npm install svelte-adapter-uws` delivers the package's
		// declared dependency tree; the tarball alone does not. Satisfy it
		// from this repo's own lockfile-resolved node_modules (hoisted, so
		// transitive dependencies ride along) via links, not the network.
		for (const entry of readdirSync(path.join(root, 'node_modules'))) {
			if (entry.startsWith('.') || entry === 'svelte-adapter-uws') continue;
			const source = path.join(root, 'node_modules', entry);
			const target = path.join(consumer, 'node_modules', entry);
			if (existsSync(target)) continue;
			symlinkSync(source, target, 'junction');
		}
	}, 180000);

	afterAll(() => {
		if (temp) rmSync(temp, { recursive: true, force: true });
	});

	it('matches the owned Markdown inventory in the npm tarball', () => {
		// Bundled dependencies carry their own documentation outside our inventory.
		const actual = files.filter((relative) => !relative.startsWith('node_modules/') && relative.toLowerCase().endsWith('.md')).sort();
		const declared = packageFiles().filter((relative) => relative.toLowerCase().endsWith('.md'));
		expect(actual).toEqual(declared);
	});

	it('loads the Vite config imports under strict dependency resolution', () => {
		// PnP reports undeclared package imports differently from Node.
		const strict = `
export async function resolve(specifier, context, next) {
	try {
		return await next(specifier, context);
	} catch (error) {
		if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
		throw Object.assign(new Error('Undeclared dependency: ' + specifier), { pnpCode: 'UNDECLARED_DEPENDENCY' });
	}
}`;
		const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
import { register } from 'node:module';
register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(strict))});
const { default: adapter } = await import('svelte-adapter-uws');
const { default: uws } = await import('svelte-adapter-uws/vite');
console.log(JSON.stringify([typeof adapter, typeof uws]));
`], { cwd: consumer, encoding: 'utf8' });
		expect(JSON.parse(result)).toEqual(['function', 'function']);
	});

	it('activates explicit contracts through the packed public subpath', () => {
		const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
import { PLATFORM_CONTRACT, TEST_PLATFORM_CONTRACT, definePlatformContract, assertPlatformContract } from 'svelte-adapter-uws/platform-contract';
const contract = definePlatformContract({ schemaVersion: 1, adapter: 'example', members: { publish: { kind: 'function', context: 'worker' } } });
assertPlatformContract({ publish() {} }, contract, { context: 'worker' });
console.log(JSON.stringify({ productionKind: PLATFORM_CONTRACT.members.publish.kind, requestContext: PLATFORM_CONTRACT.members.requestId.context, testSampler: 'onPressure' in TEST_PLATFORM_CONTRACT.members, frozen: Object.isFrozen(contract.members.publish) }));
`], { cwd: consumer, encoding: 'utf8' });
		expect(JSON.parse(result)).toEqual({ productionKind: 'function', requestContext: 'connection', testSampler: false, frozen: true });
	});
	it('resolves the install tuple through the packed package.json subpath', () => {
		const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
const resolved = import.meta.resolve('svelte-adapter-uws/package.json');
const { default: manifest } = await import('svelte-adapter-uws/package.json', { with: { type: 'json' } });
console.log(JSON.stringify({ resolved: resolved.endsWith('/node_modules/svelte-adapter-uws/package.json'), version: manifest.version, installTuple: manifest.installTuple, hasSiblings: 'siblings' in manifest.installTuple, hasPublished: 'published' in manifest.installTuple }));
`], { cwd: consumer, encoding: 'utf8' });
		const local = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
		expect(JSON.parse(result)).toEqual({ resolved: true, version: local.version, installTuple: local.installTuple, hasSiblings: false, hasPublished: false });
	});
	it('registers plugin namespaces and side-effect hooks through the packed subscriptions subpath', () => {
		const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
import { registerPluginOwnedPrefix, markSideEffectHooks, trackedSubscribe } from 'svelte-adapter-uws/subscriptions';
registerPluginOwnedPrefix('__packedplug:');
let refused = false;
try { registerPluginOwnedPrefix('room:'); } catch { refused = true; }
const hooks = markSideEffectHooks({ subscribe() {} }, ['subscribe']);
console.log(JSON.stringify({
	registered: globalThis[Symbol.for('adapter-uws.plugin-owned-topic-prefixes')].has('__packedplug:'),
	refused,
	marked: hooks.subscribe[Symbol.for('adapter-uws.hook.side-effect-only')],
	tracked: typeof trackedSubscribe
}));
`], { cwd: consumer, encoding: 'utf8' });
		expect(JSON.parse(result)).toEqual({ registered: true, refused: true, marked: true, tracked: 'function' });
	});
	it('imports and executes the authorization lock example from the packed public subpath', async () => {
		const modulePath = path.join(consumer, 'hooks.ws.mjs');
		writeFileSync(modulePath, fencedSnippet('// packed-example: plugin-authorization-lock'));
		const example = await import(pathToFileURL(modulePath).href);
		const ws = { getUserData: () => ({ userId: 'operator-1', role: 'admin' }) };
		const data = Buffer.from(JSON.stringify({
			topic: 'demo',
			action: 'reset-counter',
			payload: null
		}));

		await expect(example.message(ws, { data })).resolves.toBeUndefined();
	}, 60000);

	it('executes every standalone example against the packed tarball', () => {
		expect(executed.length).toBeGreaterThan(0);
		const failures = [];
		for (const block of executed) {
			const file = path.join(consumer, `${block.document.replace(/[^a-z0-9-]/gi, '_')}-${block.line}.mjs`);
			const body = block.content;
			writeFileSync(file, block.language === 'ts'
				? ts.transpileModule(body, {
					compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
				}).outputText
				: body);
			try {
				execFileSync(process.execPath, [file], {
					cwd: consumer,
					encoding: 'utf8',
					timeout: 120000,
					stdio: ['ignore', 'pipe', 'pipe']
				});
			} catch (error) {
				const detail = (error.stderr || error.message || '').toString().split('\n').slice(0, 6).join('\n');
				failures.push(`${block.document}:${block.line} (${block.section}) failed:\n${detail}`);
			}
		}
		expect(failures, failures.join('\n\n')).toEqual([]);
	}, 600000);
});
