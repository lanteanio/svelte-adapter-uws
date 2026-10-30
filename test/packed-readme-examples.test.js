import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inventoryMarkdown } from '../scripts/check-doc-code.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../docs/code-blocks.v1.json', import.meta.url), 'utf8'));
const sources = Object.fromEntries(manifest.documents.map(document => [document, readFileSync(new URL('../' + document, import.meta.url), 'utf8').replace(/\r\n?/g, '\n')]));

function fencedSnippet(marker) {
	const matches = Object.values(sources).filter(source => source.includes(marker));
	if (matches.length !== 1) throw new Error(`Expected one documentation snippet marker: ${marker}`);
	const readme = matches[0];
	const markerAt = readme.indexOf(marker);
	if (markerAt < 0) throw new Error(`README snippet marker not found: ${marker}`);
	const fenceAt = readme.lastIndexOf('```js\n', markerAt);
	const bodyAt = fenceAt + '```js\n'.length;
	const end = readme.indexOf('\n```', markerAt);
	if (fenceAt < 0 || end < bodyAt) throw new Error(`README snippet fence is malformed: ${marker}`);
	return readme.slice(bodyAt, end) + '\n';
}

// Fence bodies are located by CONTENT, not by the manifest's recorded line.
// Reading by line coupled this suite to a number that only regeneration keeps
// true, so a prose-only README edit landed here as `no fence opens at
// README.md:6019` - a message naming neither the cause nor the fix, minutes into
// a full run. check-doc-code now refuses a stale line, and this reads by the
// fingerprint the manifest is keyed on, so neither half depends on the other.
const FENCES_BY_KEY = new Map(
	Object.entries(sources).flatMap(([document, source]) => inventoryMarkdown(source, document))
		.map(fence => [`${fence.document}:${fence.fingerprint}:${fence.occurrence}`, fence])
);

/** Fence body by its manifest record. */
function fenceBody(block) {
	const fence = FENCES_BY_KEY.get(`${block.document}:${block.fingerprint}:${block.occurrence}`);
	if (!fence) {
		throw new Error(
			`manifest record has no matching README fence: ${block.fingerprint}:${block.occurrence} ` +
			`(recorded at ${block.document}:${block.line} in ${block.section}); ` +
			'rerun node scripts/check-doc-code.js --write'
		);
	}
	return fence.content.endsWith('\n') ? fence.content : fence.content + '\n';
}

// Every block the manifest classifies as executed/packed-runtime names this
// file as its verification target, so this file must actually run ALL of
// them - a single hand-marked snippet would let 45 of 46 "executed" labels
// ship unexecuted.
const EXECUTED = manifest.blocks.filter((block) => block.classification === 'executed');

describe('packed README examples', () => {
	let temp;
	let consumer;

	beforeAll(() => {
		temp = mkdtempSync(path.join(tmpdir(), 'adapter-uws-readme-'));
		const packArgs = ['pack', '--json', '--pack-destination', temp];
		const command = process.platform === 'win32' ? process.execPath : 'npm';
		const args = process.platform === 'win32'
			? [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...packArgs]
			: packArgs;
		const packed = JSON.parse(execFileSync(command, args, {
			cwd: root,
			encoding: 'utf8',
			timeout: 120000
		}));
		const tarball = path.join(temp, packed[0].filename);
		expect(existsSync(tarball)).toBe(true);

		consumer = path.join(temp, 'consumer');
		const installed = path.join(consumer, 'node_modules', 'svelte-adapter-uws');
		mkdirSync(installed, { recursive: true });
		execFileSync('tar', [
			'-xzf', tarball, '-C', installed, '--strip-components=1'
		], { encoding: 'utf8', timeout: 120000 });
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
console.log(JSON.stringify({ resolved: resolved.endsWith('/node_modules/svelte-adapter-uws/package.json'), version: manifest.version, siblings: manifest.installTuple.siblings, records: manifest.installTuple.published.map((record) => record.adapter) }));
`], { cwd: consumer, encoding: 'utf8' });
		const local = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
		expect(JSON.parse(result)).toEqual({ resolved: true, version: local.version, siblings: local.installTuple.siblings, records: local.installTuple.published.map((record) => record.adapter) });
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

	it('executes every fence the manifest classifies as executed against the packed tarball', () => {
		expect(EXECUTED.length).toBeGreaterThan(30);
		const failures = [];
		for (const block of EXECUTED) {
			const file = path.join(consumer, `${block.document.replace(/[^a-z0-9-]/gi, '_')}-${block.line}.mjs`);
			const body = fenceBody(block);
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
