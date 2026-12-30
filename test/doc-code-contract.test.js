import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { hasUWS, freePort, connectRealClient } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import {
	checkExamples,
	inventoryMarkdown,
	loadSources,
	packageImportProblems,
	syntaxProblem,
	typeCommentBlocks,
	typeCommentExamples,
	typeCommentProblems
} from '../scripts/check-doc-code.js';

const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const sources = loadSources();
const sampleSources = source => Object.fromEntries(Object.keys(sources).map(document => [document, document === 'README.md' ? source : '']));

describe('README code-block contract', () => {
	it('classifies and checks every current README and guide fence', () => {
		const { blocks, errors } = checkExamples(sources);
		expect(errors).toEqual([]);
		expect(blocks.length).toBe(Object.entries(sources).reduce((total, [document, source]) => total + inventoryMarkdown(source, document).length, 0));
		expect(blocks.some(block => block.mustRun && block.classification === 'executed')).toBe(true);
	}, 60000);

	it('uses the current line and content even for repeated examples', () => {
		const fence = '```js\nexport const value = 42;\n```\n';
		const { blocks, errors } = checkExamples(sampleSources('# Heading\n' + fence + fence + fence.replace('42', '43')));
		expect(errors).toEqual([]);
		expect(blocks.map(block => block.line)).toEqual([2, 5, 8]);
		expect(blocks.every(block => block.classification === 'executed')).toBe(true);
		expect(blocks[2].content).toBe('export const value = 43;\n');
	});

	it('rejects a typo that would silently demote an executable example', () => {
		const source = '```js run\nconst value = 1;\nconsole.log(vallue);\n```\n';
		expect(checkExamples(sampleSources(source)).errors).toEqual([
			expect.stringMatching(/README\.md:1: run fence must be executable .*vallue/)
		]);
	});

	it('resolves names in the scope of each reference, including object shorthand', () => {
		const source = [
			'```js run',
			'export function open(ws) { return ws.getUserData(); }',
			'export function close(socket) { return ws.getUserData(); }',
			'```',
			'```js run',
			'{ const label = "inside"; }',
			'const item = { label };',
			'```'
		].join('\n');
		expect(checkExamples(sampleSources(source)).errors).toEqual([
			expect.stringMatching(/README\.md:1: run fence must be executable .*identifiers ws\)/),
			expect.stringMatching(/README\.md:5: run fence must be executable .*identifiers label\)/)
		]);
		const fixed = source.replace('close(socket)', 'close(ws)').replace('{ label }', '{ label: "outside" }');
		expect(checkExamples(sampleSources(fixed)).errors).toEqual([]);
	});

	it.each(['js', 'typescript'])('rejects misspelled %s execution flags', language => {
		const source = '```' + language + ' rum\nawait runSimBROKEN();\n```\n';
		expect(checkExamples(sampleSources(source)).errors).toEqual([
			expect.stringContaining('README.md:1: unknown fence flag rum')
		]);
	});

	it('counts runtime statements independently of line breaks and comments', () => {
		const source = [
			'```js run',
			'import "node:fs"; console.log(1);',
			'```',
			'```js run',
			'// nothing to run',
			'```',
			'```ts run',
			'type State = { value: number };',
			'```'
		].join('\n');
		const { blocks, errors } = checkExamples(sampleSources(source));
		expect(blocks.map(block => block.classification)).toEqual(['executed', 'syntax', 'syntax']);
		expect(errors).toEqual([
			expect.stringMatching(/README\.md:4: run fence must be executable .*no-runtime-code/),
			expect.stringMatching(/README\.md:7: run fence must be executable .*no-runtime-code/)
		]);
	}, 60000);

	it.each(['docs/adapter-options.md', 'docs/coalesced-delivery.md', 'docs/plugins.md', 'docs/smooth-authority.md'])('reports the fence or missing source in %s', (guide) => {
		const sample = { ...sampleSources(''), [guide]: '# Authority\n\n```unknown\nexample\n```\n' };
		expect(checkExamples(sample).errors).toEqual([expect.stringContaining(guide + ':3: no compiler channel for language unknown')]);
		delete sample[guide];
		expect(checkExamples(sample).errors).toContain('missing documentation source: ' + guide);
	});

	it('checks the package API and TypeScript semantics on parsed examples', () => {
		const source = [
			'```js',
			"import { withLock, createLock } from 'svelte-adapter-uws/plugins/lock';",
			'createLock.nonexistent();',
			'```',
			'```ts',
			'const n: number = "string";',
			'```'
		].join('\n');
		const { errors } = checkExamples(sampleSources(source));
		expect(errors).toContainEqual(expect.stringContaining('has no declared export withLock'));
		expect(errors).toContainEqual(expect.stringContaining('declaration does not mention member nonexistent'));
		expect(errors).toContainEqual(expect.stringContaining('README.md:5: typescript failed: TS2322'));
	}, 60000);

	it('isolates declarations across fences and reloads them for the next check', () => {
		const root = mkdtempSync(join(tmpdir(), 'doc-types-'));
		try {
			const pkg = { name: 'example', exports: { '.': { types: './index.d.ts' } } };
			writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
			const declaration = join(root, 'index.d.ts');
			writeFileSync(declaration, 'export declare const amount: number;');
			const fence = code => '~~~ts\n' + code + '\n~~~\n';
			const sources = sampleSources([
				'<!-- doc-code: ambient names="currentItem" -->',
				fence('const first = currentItem;'),
				fence('const second = currentItem;'),
				fence("import { one } from './app.js'; one();"),
				fence("import { two } from './app.js'; two();"),
				'<!-- doc-code: no-run reason="app-context: declaration-only package" -->',
				fence("import { amount } from 'example'; const total: number = amount;")
			].join('\n'));
			expect(checkExamples(sources, root).errors).toEqual([
				expect.stringContaining("Cannot find name 'currentItem'")
			]);
			writeFileSync(declaration, 'export declare const amount: string;');
			expect(checkExamples(sources, root).errors).toEqual([
				expect.stringContaining("Cannot find name 'currentItem'"),
				expect.stringContaining('TS2322')
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 60000);

	it('distinguishes standalone syntax, intentional fragments, and manual commands', () => {
		const marker = '<!-- doc-code: fragment reason="deliberate excerpt" -->';
		const source = [
			'# Samples',
			'```js',
			'export const valid = config.value;',
			'```',
			marker,
			'```js',
			'const = broken;',
			'```',
			'```bash',
			'npm test',
			'```'
		].join('\n');
		const { blocks, errors } = checkExamples(sampleSources(source));
		expect(blocks.map(block => block.classification)).toEqual(['syntax', 'fragment', 'command']);
		expect(errors).toEqual([]);

		const unmarked = source.replace(marker + '\n', '');
		expect(checkExamples(sampleSources(unmarked)).errors)
			.toContainEqual(expect.stringContaining('deliberate excerpt needs <!-- doc-code: fragment'));
	});

	it('uses the language compiler rather than accepting malformed code as metadata', () => {
		expect(syntaxProblem({ language: 'js', content: 'export const ok = 1;' })).toBeNull();
		expect(syntaxProblem({ language: 'js', content: 'export const = 1;' })).not.toBeNull();
		expect(syntaxProblem({ language: 'ts', content: 'const value: number = 1;' })).toBeNull();
		expect(syntaxProblem({ language: 'svelte', content: '<button>{label}</button>' })).toBeNull();
		expect(syntaxProblem({ language: 'json', content: '{"ok":true}' })).toBeNull();
		expect(syntaxProblem({ language: 'yaml', content: 'ok: true\n' })).toBeNull();
	});

	it('rejects README imports that are not present on the packaged declaration', () => {
		expect(packageImportProblems({
			language: 'js',
			content: "import { createLock } from 'svelte-adapter-uws/plugins/lock';\n"
		})).toEqual([]);
		expect(packageImportProblems({
			language: 'js',
			content: "import { withLock } from 'svelte-adapter-uws/plugins/lock';\n"
		})).toContain('svelte-adapter-uws/plugins/lock has no declared export withLock');
	});

	it('checks the imports and names of the examples in type comments', () => {
		const blocks = typeCommentBlocks();
		expect(blocks.length).toBeGreaterThan(100);
		expect(typeCommentProblems(blocks)).toEqual([]);
		const comment = (...code) => typeCommentProblems(typeCommentExamples(['/** First. */', '/**', ' * @example', ' * ```js', ...code.map(line => ' * ' + line), ' * ```', ' */'].join('\n'), 'src/x.d.ts'));
		expect(comment("import { live } from 'svelte-realtime/server';")).toEqual(['src/x.d.ts:4: imports svelte-realtime, whose names this package cannot check']);
		expect(comment("import { withLock } from 'svelte-adapter-uws/plugins/lock';")).toEqual(['src/x.d.ts:4: svelte-adapter-uws/plugins/lock has no declared export withLock']);
		expect(comment("import * as client from 'svelte-adapter-uws/client';", 'client.vanishedCall();')).toEqual(['src/x.d.ts:4: svelte-adapter-uws/client declaration does not mention member vanishedCall']);
		expect(comment("import { on } from 'svelte-adapter-uws/client';", 'return on;')).toEqual([]);
	});

	it('checks namespace members against values exported by the selected entry', () => {
		const comment = (entry, code, kind = '') => typeCommentProblems(typeCommentExamples([
			'/**', ' * ```ts', " * import " + kind + "* as client from 'svelte-adapter-uws/" + entry + "';",
			' * ' + code, ' * ```', ' */'
		].join('\n'), 'src/example.d.ts'));
		expect(comment('client', 'client.connect();')).toEqual([]);
		expect(comment('client', "client['connect' as const]();")).toEqual([]);
		expect(comment('client', "const { [('connect')]: open } = client; open();")).toEqual([]);
		expect(comment('client', "const unavailable = 'connect'; client[unavailable]();")).toEqual([]);
		expect(comment('client', 'type Options = client.ConnectOptions;', 'type ')).toEqual([]);
		expect(comment('client', 'client.connect();', 'type ')).toEqual([
			'src/example.d.ts:2: svelte-adapter-uws/client namespace was imported only as a type'
		]);
		expect(comment('client', 'function use(client: {unavailable(): void}) { client.unavailable(); }')).toEqual([]);
		expect(comment('client', 'const { connect: open, ...rest } = client; open();')).toEqual([]);
		expect(comment('client/core', 'client.connectCore();')).toEqual([]);
		for (const [entry, code, name] of [
			['client', 'client.unavailable();', 'unavailable'],
			['client', '(client).unavailable();', 'unavailable'],
			['client', 'client!.unavailable();', 'unavailable'],
			['client', 'client[`unavailable`]();', 'unavailable'],
			['client', "const { ['unavailable']: call } = client;", 'unavailable'],
			['client', "client['unavailable']();", 'unavailable'],
			['client', "client[('unavailable')]();", 'unavailable'],
			['client', "client['unavailable' as const]();", 'unavailable'],
			['client', "const { [('unavailable' as const)]: call } = client;", 'unavailable'],
			['client', "const { 'unavailable': missing } = client;", 'unavailable'],
			['client', 'client.ConnectOptions();', 'ConnectOptions'],
			['client/core', 'client.connect();', 'connect']
		]) {
			expect(comment(entry, code)).toEqual([
				'src/example.d.ts:2: svelte-adapter-uws/' + entry + ' declaration does not mention member ' + name
			]);
		}
	});

	it('says who may subscribe next to every printed upgrade hook', () => {
		// Behind an upgrade hook the server refuses every topic that neither a subscribe
		// hook nor a grant allows, so a hook pasted alone locks all visitors out.
		const guide = 'docs/migrations/0.5-to-0.6.md';
		const texts = { ...sources, [guide]: readFileSync(new URL('../' + guide, import.meta.url), 'utf8') };
		const printed = Object.entries(texts).flatMap(([document, source]) => {
			const lines = source.replaceAll('\r', '').split('\n');
			// The paragraph below the example may say it as well.
			return inventoryMarkdown(source, document).map(block => ({
				...block, below: lines.slice(block.line + block.content.split('\n').length).join('\n').trim().split('\n\n')[0]
			}));
		}).concat(typeCommentBlocks()).filter(block => /export (?:async )?function upgrade\b/.test(block.content));
		expect(printed.length).toBeGreaterThan(6);
		const silent = printed.filter(block => !/function subscribe\b|platform\.subscribe\(/.test(block.content) && !/\bgrant\b/.test(block.below));
		expect(silent.map(block => block.document + ':' + block.line)).toEqual([]);
	});

	it.skipIf(!hasUWS).each([['one process', {}], ['two workers', { CLUSTER_WORKERS: '2', CLUSTER_MODE: 'acceptor' }]])('runs the init and shutdown examples of the type comments as a hooks file with %s', async (_name, env) => {
		const examples = typeCommentBlocks().filter(block => /\bticks\b/.test(block.content));
		expect(readFileSync(new URL('./fixture/src/hooks.ws.hook-examples.js', import.meta.url), 'utf8').replaceAll('\r', '')).toBe(examples.map(block => block.content).join('\n').replace(/^(?: {2})+/gm, indent => '\t'.repeat(indent.length / 2)));
		expect(buildFixtureOnce('hookexamples')).toBe(true);
		const dir = mkdtempSync(join(tmpdir(), 'uws-hook-examples-'));
		const port = await freePort();
		const child = spawn(process.execPath, [fileURLToPath(new URL('./fixture/' + variantOut('hookexamples') + '/index.js', import.meta.url))], {
			cwd: dir,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: 'http://127.0.0.1:' + port, ...env }
		});
		const exited = new Promise(resolve => child.once('exit', resolve));
		let output = '', client;
		for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
		try {
			await expect.poll(() => fetch('http://127.0.0.1:' + port + '/readyz').then(res => res.status, () => 0), { timeout: 30000 }).toBe(200);
			client = await connectRealClient('ws://127.0.0.1:' + port + '/ws');
			client.send({ type: 'subscribe', topic: 'clock' });
			// A worker that ended in its timer would never reach its second tick.
			expect(await client.waitFor(frame => frame?.event === 'tick' && frame.data > 1, 10000), output).not.toBeNull();
			expect(output).not.toContain('worker-error');
			if (process.platform === 'win32') return;
			child.kill('SIGTERM');
			expect(await exited, output).toBe(0);
			const ticks = readFileSync(join(dir, 'ticks.txt'), 'utf8');
			expect(ticks).toMatch(/^\d+$/);
			// Every worker writes the file, and the last one may have started later.
			if (!env.CLUSTER_WORKERS) expect(Number(ticks)).toBeGreaterThan(1);
		} finally {
			client?.close();
			child.kill('SIGKILL');
			await exited;
			rmSync(dir, { recursive: true, force: true });
		}
	}, 400000);

	it('runs in normal, docs, test, and publication gates', () => {
		expect(PACKAGE.scripts['check:docs-code']).toBe('node scripts/check-doc-code.js');
		expect(PACKAGE.scripts.check).toContain('node scripts/check-doc-code.js');
		expect(PACKAGE.scripts['verify:docs']).toContain('node scripts/check-doc-code.js');
		expect(PACKAGE.scripts.pretest).toBe('npm run check');
		expect(PACKAGE.scripts.prepublishOnly).toContain('npm run check');
	});
});
