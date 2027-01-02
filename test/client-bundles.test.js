// The browser client ships inside every application bundle that imports it,
// so what a bundler keeps from it is part of its contract. These tests bundle
// the package the way an application's production build does - minified ESM
// for the browser, tree-shaken, `svelte` left to the application - and check
// upper size limits and two more properties:
//
//   1. that an entry which never opens a connection carries none of it, one
//      which never touches a topic carries none of the topic plane, and no
//      bundle carries the server's observability manifest;
//   2. that every trimmed bundle still works: run as a program, each one
//      opens its connection, speaks the same hello, and delivers what its
//      imports promise - including a sink codec that is the only thing an
//      application imports besides `status`.
//
// The `sideEffects` declaration in package.json is checked here too: every
// module it leaves out must have no top-level code a bundler would keep.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { build } from 'esbuild';
import { parse } from 'acorn';
import { afterAll, describe, expect, it } from 'vitest';
import { buildBinaryGenerationFrame } from '../src/runtime/wire.js';
import { encodeValue } from '../src/runtime/wire-value.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

// Measured with the locked esbuild and Node's default Brotli quality.
// The 2% allowance covers small changes in minification and compression.
// Only a larger download can exceed it. The cursor renderer is lazy.
const BROTLI_BYTES = {
	status: 6015,
	connect: 14025,
	connectCore: 8662,
	'reserved events': 7284,
	getSendConnection: 6714,
	withManagedTopics: 8245,
	on: 11474,
	crud: 12258,
	'namespace connect + status': 14173,
	full: 17124,
	'plugins/presence/client': 14592,
	'plugins/replay/client': 13008,
	'plugins/crdt/client': 7002,
	'plugins/crdt/channel': 43294,
	'plugins/crdt/sync': 22042,
	'plugins/cursor/client (eager)': 23603,
	'plugins/smooth/client': 36061
};

const checkedSizes = new Set();

afterAll(() => {
	for (const name of Object.keys(BROTLI_BYTES)) expect(checkedSizes, name).toContain(name);
});

/** @param {string} name @param {{ contents: Uint8Array }[]} files */
function checkSize(name, files) {
	checkedSizes.add(name);
	const recorded = BROTLI_BYTES[name];
	const report = process.env.CLIENT_BUNDLE_REPORT === '1';
	if (!report && recorded === undefined) return;
	const brotli = files.reduce((total, file) => total + brotliCompressSync(file.contents).length, 0);
	if (report) {
		const raw = files.reduce((total, file) => total + file.contents.length, 0);
		console.log(`${name}: ${raw} raw / ${brotli} brotli`);
	}
	if (recorded !== undefined) {
		const limit = Math.ceil(recorded * 1.02);
		expect(brotli, `${name} Brotli bytes`).toBeLessThanOrEqual(limit);
	}
}

/**
 * Bundle one application entry the way the size figures are quoted: minified
 * ESM for the browser, `svelte` external, brotli at Node's default quality.
 * @param {string} contents
 * @param {boolean} [splitting]
 * @param {Record<string, string>} [define]
 */
async function bundleForBrowser(contents, splitting = false, define) {
	const result = await build({
		stdin: { contents, resolveDir: root, loader: 'js' },
		bundle: true,
		minifySyntax: true,
		minifyWhitespace: true,
		minifyIdentifiers: define === undefined,
		define,
		format: 'esm',
		platform: 'browser',
		conditions: ['browser'],
		external: ['svelte', 'svelte/*'],
		write: false,
		metafile: true,
		...(splitting ? { splitting, outdir: 'split' } : { outfile: 'entry.js' }),
		absWorkingDir: root,
		logLevel: 'silent'
	});
	if (splitting) {
		const outputs = result.metafile.outputs;
		const [entry] = Object.entries(outputs).find(([, output]) => output.entryPoint === '<stdin>');
		const eager = new Set([entry]);
		for (const file of eager) {
			for (const dependency of outputs[file].imports) {
				if (dependency.kind === 'import-statement' && !dependency.external) eager.add(dependency.path);
			}
		}
		const files = result.outputFiles.filter((file) => eager.has(path.relative(root, file.path).replaceAll('\\', '/')));
		expect(files).toHaveLength(eager.size);
		const inputsOf = (files) => [...files].flatMap((file) => Object.keys(outputs[file].inputs));
		return {
			files,
			inputs: inputsOf(eager),
			lazyInputs: inputsOf(Object.keys(outputs).filter((file) => !eager.has(file)))
		};
	}
	const output = Object.values(result.metafile.outputs)[0];
	/** @type {Record<string, number>} */
	const modules = {};
	for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
		if (bytesInOutput > 0) modules[file.replaceAll('\\', '/')] = bytesInOutput;
	}
	return {
		text: result.outputFiles[0].text,
		files: result.outputFiles,
		inputs: Object.keys(result.metafile.inputs).map((file) => file.replaceAll('\\', '/')),
		modules
	};
}

const ENTRIES = {
	status: "import { status } from 'svelte-adapter-uws/client'; globalThis.keep = [status];",
	connect: "import { connect } from 'svelte-adapter-uws/client'; globalThis.keep = [connect];",
	connectCore: "import { connectCore } from 'svelte-adapter-uws/client'; globalThis.keep = [connectCore];",
	'reserved events': "import { getCoreConnection, onReservedEvent } from 'svelte-adapter-uws/client/core'; globalThis.keep = [getCoreConnection, onReservedEvent];",
	// What svelte-realtime imports for a page that only calls functions, and for one that shows rows.
	getSendConnection: "import { getSendConnection, onReservedEvent } from 'svelte-adapter-uws/client/core'; globalThis.keep = [getSendConnection, onReservedEvent];",
	withManagedTopics: "import { getSendConnection, onReservedEvent, withManagedTopics } from 'svelte-adapter-uws/client/core'; globalThis.keep = [getSendConnection, onReservedEvent, withManagedTopics];",
	on: "import { on } from 'svelte-adapter-uws/client'; globalThis.keep = [on];",
	crud: "import { crud } from 'svelte-adapter-uws/client'; globalThis.keep = [crud];",
	// svelte-realtime's shape: a namespace import whose members are read statically.
	'namespace connect + status': "import * as client from 'svelte-adapter-uws/client'; globalThis.keep = [client.connect, client.status];",
	full: "export * from 'svelte-adapter-uws/client';"
};

const eagerCursor = 'plugins/cursor/client (eager)';

describe('cursor entry points', () => {
	it('keeps canvas, worker and smoothing modules out of the store entry', async () => {
		const bundle = await bundleForBrowser("export * from 'svelte-adapter-uws/plugins/cursor/store';");
		expect(Object.keys(bundle.modules)).toContain('src/plugins/cursor/cursor-store.js');
		expect(bundle.inputs.filter((file) => file.startsWith('src/plugins/cursor/render/') ||
			file.startsWith('src/plugins/smooth/') || /(?:canvas-fallback|cursor-worker|cursor\/client)\.js$/.test(file)))
			.toEqual([]);
	});

	it('loads the canvas renderer and smoother only through the split fallback chunk', async () => {
		const bundle = await bundleForBrowser("export * from 'svelte-adapter-uws/plugins/cursor/client';", true);
		checkSize(eagerCursor, bundle.files);
		for (const module of ['src/plugins/cursor/canvas-fallback.js', 'src/plugins/cursor/render/webgl2.js',
			'src/plugins/smooth/clock.js', 'src/plugins/smooth/interpolate.js']) {
			expect(bundle.inputs).not.toContain(module);
			expect(bundle.lazyInputs).toContain(module);
		}
	});
});

const RPC_IMPORTS = "import { connectCore, status, failure, overloads, revoked, onRequest } from 'svelte-adapter-uws/client'; globalThis.keep = [connectCore, status, failure, overloads, revoked, onRequest];";

describe('browser client bundles', () => {
	it('keeps shape decoding without the optional shape encoder in Smooth', async () => {
		const { text } = await bundleForBrowser("export * from 'svelte-adapter-uws/plugins/smooth/client';", false, {});
		expect(text).toContain('readShapeDef');
		expect(text).toContain('readShapeRef');
		expect(text).not.toContain('shapeIntern');
		expect(text).not.toContain('ShapeTable');
	});

	/**
	 * The chunks of a Vite build with one page per entry. Vite runs in a process of
	 * its own, as its native bundler refuses the arrays of this realm.
	 * @param {Record<string, string>} pages
	 * @returns {{ file: string, name: string, imports: string[], modules: string }[]}
	 */
	function viteChunks(pages) {
		const script = `
			import { build } from 'vite';
			const pages = ${JSON.stringify(pages)};
			const page = (id) => /(\\w+)\\.page\\.js$/.exec(id)?.[1];
			const { output } = await build({
				configFile: false,
				logLevel: 'silent',
				plugins: [{
					name: 'entry',
					enforce: 'pre',
					resolveId: (id) => page(id) ? '\\0' + page(id) + '.page.js' : id.startsWith('svelte/') ? { id, external: true } : null,
					load: (id) => pages[page(id)] ?? null
				}],
				build: { write: false, rollupOptions: { input: Object.fromEntries(Object.keys(pages).map((name) => [name, name + '.page.js'])) } }
			});
			console.log(JSON.stringify(output.filter((c) => c.type === 'chunk').map((c) => ({ file: c.fileName, name: c.isEntry ? c.name : '', imports: c.imports, modules: Object.keys(c.modules).join() }))));`;
		return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8' }));
	}

	it('loads no topic code on a page that uses none, next to pages that do', () => {
		const page = (/** @type {string} */ names) => `import { ${names} } from 'svelte-adapter-uws/client'; globalThis.keep = [${names}];`;
		const chunks = viteChunks({ status: page('status, failure, ready, onRequest'), connect: page('connect'), on: page('on') });
		const loaded = (/** @type {string} */ name) => {
			const files = new Set([chunks.find((chunk) => chunk.name === name)?.file]);
			for (const file of files) for (const next of chunks.find((chunk) => chunk.file === file)?.imports ?? []) files.add(next);
			return chunks.filter((chunk) => files.has(chunk.file)).map((chunk) => chunk.modules).join();
		};
		expect(loaded('status')).toContain('src/client-connection.js');
		expect(loaded('status')).not.toMatch(/src\/client-(topics|managed-topics|connect|connect-options)\.js/);
		expect(loaded('on')).toContain('src/client-topics.js');
		expect(loaded('on')).not.toContain('src/client-connect-options.js');
		expect(loaded('connect')).toContain('src/client-connect-options.js');
	});

	it('loads no topic code on a page that only sends, next to one with topics of the server', () => {
		const page = (/** @type {string} */ names) => `import { ${names} } from 'svelte-adapter-uws/client/core'; globalThis.keep = [${names}];`;
		const chunks = viteChunks({ sends: page('getSendConnection, onReservedEvent'), shows: page('getSendConnection, onReservedEvent, withManagedTopics') });
		const loaded = (/** @type {string} */ name) => {
			const files = new Set([chunks.find((chunk) => chunk.name === name)?.file]);
			for (const file of files) for (const next of chunks.find((chunk) => chunk.file === file)?.imports ?? []) files.add(next);
			return chunks.filter((chunk) => files.has(chunk.file)).map((chunk) => chunk.modules).join();
		};
		expect(loaded('sends')).toContain('src/client-connection.js');
		expect(loaded('sends')).not.toContain('src/client-managed-topics.js');
		expect(loaded('shows')).toContain('src/client-managed-topics.js');
	});

	it('loads the binary command sender late when it is imported from its own entry', () => {
		// esbuild alone would keep the sender with the smooth client, which exports
		// it as well.
		const chunks = viteChunks({ app: "import { createSmoothChannel } from 'svelte-adapter-uws/plugins/smooth/client'; globalThis.keep = [createSmoothChannel, () => import('svelte-adapter-uws/plugins/smooth/commands')];" });
		const holds = (name) => chunks.filter((chunk) => chunk.modules.includes('smooth/' + name + '.js'));
		const [sender, ...copies] = holds('commands');
		expect(copies).toEqual([]);
		expect(holds('command-codec')).toEqual([sender]);
		const [client] = holds('client');
		expect(client).not.toBe(sender);
		expect(client.imports).not.toContain(sender.file);
	});

	it('drops plugin spelling suggestions only from production browser builds', async () => {
		const contents = "export * from 'svelte-adapter-uws/plugins/smooth/client';";
		for (const [name, define, hasSuggestion] of [
			['browser production', { 'import.meta.env.DEV': 'false', 'import.meta.env.SSR': 'false' }, false],
			['server production', { 'import.meta.env.DEV': 'false', 'import.meta.env.SSR': 'true' }, true],
			['no Vite environment', {}, true]
		]) {
			const bundle = await bundleForBrowser(contents, false, define);
			expect(bundle.text, name).toContain('unknown ');
			expect(bundle.text.includes('did you mean'), name).toBe(hasSuggestion);
			expect(bundle.text.includes('suggestOptionKey'), name).toBe(hasSuggestion);
		}
	});

	it.each(Object.entries(ENTRIES))('keeps WebTransport and server diagnostics out of %s', async (name, contents) => {
		const { files, modules } = await bundleForBrowser(contents);
		checkSize(name, files);
		for (const file of Object.keys(modules)) {
			expect(file, name).not.toMatch(/runtime\/(observability-manifest|diagnostic-format|transport-metrics)\.js$/);
			expect(file, name).not.toMatch(/client-webtransport(-socket)?\.js$/);
		}
	});

	const subpaths = Object.keys(pkg.exports).filter((subpath) => subpath.endsWith('/client')
		|| subpath.startsWith('./client/') || subpath === './plugins/crdt/channel' || subpath === './plugins/crdt/sync'
		|| subpath === './plugins/cursor/store');

	it('measures every entry with a download limit', () => {
		const required = [...Object.keys(ENTRIES), eagerCursor, 'plugins/presence/client',
			'plugins/replay/client', 'plugins/crdt/client', 'plugins/crdt/channel', 'plugins/crdt/sync', 'plugins/smooth/client'];
		for (const name of required) expect(BROTLI_BYTES[name], name).toBeGreaterThan(0);

		const measured = new Set([...Object.keys(ENTRIES), eagerCursor, ...subpaths.map((path) => path.slice(2))]);
		for (const name of Object.keys(BROTLI_BYTES)) expect(measured, name).toContain(name);
	});

	it.each(subpaths)('leaves server-only modules out of %s', async (subpath) => {
		const contents = 'export * from ' + JSON.stringify(pkg.name + subpath.slice(1));
		const { files, inputs, modules } = await bundleForBrowser(contents);
		checkSize(subpath.slice(2), files);
		const names = Object.keys(modules);
		for (const internal of ['ws-symbols', 'subscription-topics', 'topic']) {
			expect(names, subpath).not.toContain('src/runtime/utils/' + internal + '.js');
		}
		if (subpath === './plugins/smooth/client') {
			// Check the resolved graph even if tree shaking removes all encoder bytes.
			expect(inputs, subpath).not.toContain('src/plugins/smooth/cell-codec.js');
		}
	});

	it('keeps the connection out of an entry that never opens one', async () => {
		const bundle = await bundleForBrowser("import { classifyCloseCode, nextReconnectDelay, sessionGeneration, setTopicManaged } from 'svelte-adapter-uws/client'; globalThis.keep = [classifyCloseCode, nextReconnectDelay, sessionGeneration, setTopicManaged];");
		expect(bundle.text).not.toContain('WebSocket');
		expect(bundle.text).not.toContain('hello');
		expect(bundle.text).not.toContain('subscribe-batch');
	});

	it('carries no topic plane in an entry that never touches a topic', async () => {
		for (const contents of [
			ENTRIES.status,
			"import { ready, failure, denials, overloads, revoked, onRequest, bindIngress } from 'svelte-adapter-uws/client'; globalThis.keep = [ready, failure, denials, overloads, revoked, onRequest, bindIngress];"
		]) {
			const bundle = await bundleForBrowser(contents);
			expect(Object.keys(bundle.modules)).toContain('src/client-connection.js');
			expect(Object.keys(bundle.modules)).not.toContain('src/client-topics.js');
			expect(Object.keys(bundle.modules)).not.toContain('src/client-managed-topics.js');
			expect(bundle.text).not.toContain('subscribe-batch');
			// Nor the frame state a plane would start from, nor the source-gap
			// notice check only a receiver runs.
			expect(bundle.text).not.toContain('wire-id');
			expect(bundle.text).not.toContain('__realtime.gap');
			// Nor the `features` record, which only an entry that reads it keeps.
			expect(bundle.text).not.toContain('sourceGap');
			// Nor the `resolveUrl` provider machinery, which only `connect()` wires.
			expect(bundle.text).not.toContain('url-provider');
			expect(bundle.text).not.toContain('resolveUrl');
		}
	});

	it('keeps auth, binary writers and unused clocks out of a status-only bundle', async () => {
		const bundle = await bundleForBrowser(ENTRIES.status);
		expect(Object.keys(bundle.modules)).not.toContain('src/client-ingress.js');
		expect(Object.keys(bundle.modules)).not.toContain('src/runtime/wire.js');
		expect(bundle.text).not.toContain('auth-preflight');
		expect(bundle.text).not.toContain('wallEpoch');
		expect(bundle.text).not.toContain('setImmediate');
	});

	it('carries sending, requests and the notice stores only for a page that can reach them', async () => {
		// One text of each part that no minifier changes.
		const parts = {
			sending: 'svti.me/client-queue',
			requests: 'The reply has ',
			overloads: 'message-overloaded',
			ingress: 'ingress-bound',
			codecs: 'onAttach'
		};
		const { status, on, connect, connectCore } = ENTRIES;
		for (const [name, contents, expected] of [
			['status', status, []],
			['on', on, []],
			['onRequest', "import { onRequest } from 'svelte-adapter-uws/client'; globalThis.keep = [onRequest];", ['requests']],
			['overloads', "import { overloads } from 'svelte-adapter-uws/client'; globalThis.keep = [overloads];", ['overloads']],
			['bindIngress', "import { bindIngress } from 'svelte-adapter-uws/client'; globalThis.keep = [bindIngress];", ['ingress']],
			['registerWireCodec', "import { registerWireCodec } from 'svelte-adapter-uws/client'; globalThis.keep = [registerWireCodec];", ['codecs']],
			['connect', connect, ['sending', 'requests', 'overloads']],
			['connectCore', connectCore, ['sending', 'requests', 'overloads']],
			['getSendConnection', ENTRIES.getSendConnection, ['sending']],
			['withManagedTopics', ENTRIES.withManagedTopics, ['sending']]
		]) {
			const { text } = await bundleForBrowser(contents);
			expect(Object.keys(parts).filter((part) => text.includes(parts[part])), name).toEqual(expected);
		}
	});

	it('keeps topics out of the core connection and a complete RPC-only import', async () => {
		for (const contents of [ENTRIES.connectCore, ENTRIES['reserved events'], ENTRIES.getSendConnection, RPC_IMPORTS]) {
			const bundle = await bundleForBrowser(contents);
			expect(Object.keys(bundle.modules)).toContain('src/client-connection.js');
			expect(Object.keys(bundle.modules)).not.toContain('src/client-topics.js');
			expect(Object.keys(bundle.modules)).not.toContain('src/client-managed-topics.js');
			expect(bundle.text).not.toContain('subscribe-batch');
			expect(bundle.text).not.toContain('wire-id');
		}
	});

	it('sends no subscribe frame on a page whose topics the server subscribes', async () => {
		const { modules, text } = await bundleForBrowser(ENTRIES.withManagedTopics);
		expect(Object.keys(modules)).toContain('src/client-managed-topics.js');
		expect(Object.keys(modules)).not.toContain('src/client-topics.js');
		// Nor the binary frames, the offsets and the flow window of such topics.
		expect(text).not.toMatch(/"subscribe(-batch)?"|request-n|wire-id|game\.fanout|lease-ok|highestEpoch/);
		expect(Object.keys(modules)).not.toContain('src/client-wire.js');
		// The release of a topic is its own frame.
		expect(text).toContain('unsubscribe-batch');
	});

	it('keeps dynamically imported topics out of the eager core subpath', async () => {
		const bundle = await bundleForBrowser(`
			import { connectCore } from 'svelte-adapter-uws/client/core';
			globalThis.connection = connectCore();
			globalThis.attach = async (topic) => {
				const { on } = await import('svelte-adapter-uws/client');
				return on(topic);
			};
		`, true);
		expect(bundle.inputs).not.toContain('src/client-topics.js');
		expect(bundle.lazyInputs).toContain('src/client-topics.js');
	});

	it('keeps ingress writers out of common connection and subscription imports', async () => {
		for (const name of ['connect', 'on', 'crud']) {
			const bundle = await bundleForBrowser(ENTRIES[name]);
			expect(Object.keys(bundle.modules), name).not.toContain('src/client-ingress.js');
			expect(bundle.text, name).not.toContain('ingress-bind');
		}
	});

	it('leaves resolveUrl and auth preflight out of entries that never import connect', async () => {
		for (const name of ['status', 'reserved events', 'on', 'crud']) {
			const bundle = await bundleForBrowser(ENTRIES[name]);
			expect(bundle.text, name).not.toContain('url-provider');
			expect(bundle.text, name).not.toContain('resolveUrl');
			expect(bundle.text, name).not.toContain('auth-preflight');
		}
	});

	it.each(['connect', 'on', 'crud', 'lookup', 'latest', 'count', 'once', 'onDerived', 'registerWireCodec'])('links the topic plane through %s', async (name) => {
		const bundle = await bundleForBrowser(`import { ${name} } from 'svelte-adapter-uws/client'; globalThis.keep = [${name}];`);
		// Only the plane itself sends a subscribe-batch; client-topics.js can
		// be present for makeScan or managedTopics without the plane.
		expect(bundle.text, name).toContain('subscribe-batch');
	});

	it('adds nothing to a bundle that imports the client only for its side effects', async () => {
		const bundle = await bundleForBrowser("import 'svelte-adapter-uws/client';");
		expect(bundle.text.trim()).toBe('');
	});
});

describe('the sideEffects declaration', () => {
	/** @param {string} dir @returns {string[]} */
	function modules(dir) {
		return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const file = path.join(dir, entry.name);
			return entry.isDirectory() ? modules(file) : file.endsWith('.js') ? [file] : [];
		});
	}

	const declared = new Set(pkg.sideEffects);
	const files = modules(path.join(root, 'src')).map((file) => path.relative(root, file).replaceAll('\\', '/'));
	const undeclared = files.filter((file) => !declared.has('./' + file));

	it('declares only existing files as side-effectful', () => {
		for (const file of declared) expect(files).toContain(file.slice(2));
	});

	it.each(undeclared)('can omit %s without dropping top-level effects', async (file) => {
		const absolute = path.join(root, file);
		// Bundle a bare import of the module alone, every import of its own
		// external, and resolve it through a plugin so the package.json
		// declaration under test does not decide the answer.
		const result = await build({
			stdin: { contents: `import ${JSON.stringify(absolute.replaceAll('\\', '/'))};`, resolveDir: root, loader: 'js' },
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			minifySyntax: true,
			write: false,
			logLevel: 'silent',
			plugins: [{
				name: 'isolate',
				setup(b) {
					b.onResolve({ filter: /.*/ }, (args) => args.importer === '<stdin>'
						? { path: absolute, sideEffects: true }
						: { path: args.path, external: true });
				}
			}]
		});
		const code = parse(result.outputFiles[0].text, { sourceType: 'module', ecmaVersion: 'latest' });
		const kept = code.body.filter((node) => node.type !== 'ImportDeclaration'
			&& node.type !== 'ExportAllDeclaration'
			&& (node.type !== 'ExportNamedDeclaration' || node.declaration));
		expect(kept.map((node) => node.type), file).toEqual([]);
		const original = parse(readFileSync(absolute, 'utf8'), { sourceType: 'module', ecmaVersion: 'latest' });
		const bareImports = original.body.filter((node) => node.type === 'ImportDeclaration' && node.specifiers.length === 0);
		expect(bareImports.map((node) => node.source.value), file).toEqual([]);
	});

	it.each(['crdt', 'cursor', 'presence', 'smooth'])('keeps the %s client codec registration on bare import', async (plugin) => {
		const contents = 'import ' + JSON.stringify(pkg.name + '/plugins/' + plugin + '/client') + ';';
		const bundle = await bundleForBrowser(contents);
		expect(bundle.text).toContain('__' + plugin + ':');
	});
});

describe('trimmed bundles run', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'client-bundles-'));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	// A fake socket and a page: every scenario drives the client exactly as a
	// browser would, through the WebSocket events, and prints what it saw.
	const PRELUDE = `
		const sockets = [];
		globalThis.WebSocket = class FakeSocket {
			static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
			constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
			send(data) { this.sent.push(typeof data === 'string' ? data : Array.from(data)); }
			close() { this.readyState = 3; }
		};
		const listeners = { addEventListener() {}, removeEventListener() {} };
		globalThis.window = { ...listeners, location: { protocol: 'http:', host: 'app.test', origin: 'http://app.test' } };
		globalThis.document = { ...listeners, hidden: false };
		const open = (sock) => { sock.readyState = 1; sock.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' }); };
		const frame = (sock, value) => sock.onmessage({ data: JSON.stringify(value) });
		const binary = (sock, bytes) => sock.onmessage({ data: new Uint8Array(bytes).buffer });
		const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
		const hello = (sock) => JSON.parse(sock.sent.find((m) => typeof m === 'string' && m.includes('"hello"'))).caps;
		const report = (value) => { console.log(JSON.stringify(value)); process.exit(0); };
	`;

	/** @param {string} name @param {string} contents @param {boolean} [splitting] */
	async function run(name, contents, splitting = false) {
		const file = path.join(dir, name + '.mjs');
		const result = await build({
			stdin: { contents: PRELUDE + contents, sourcefile: name + '.js', resolveDir: root, loader: 'js' },
			bundle: true,
			minify: true,
			format: 'esm',
			platform: 'node',
			splitting,
			outdir: dir,
			entryNames: name,
			outExtension: { '.js': '.mjs' },
			write: false,
			logLevel: 'silent'
		});
		for (const output of result.outputFiles) writeFileSync(output.path, output.text);
		const out = execFileSync(process.execPath, [file], { encoding: 'utf8', timeout: 20000 });
		return { report: JSON.parse(out.trim().split('\n').pop()), text: readFileSync(file, 'utf8') };
	}

	const CAPS = ['batch', 'batch.hoist:1', 'lease', 'wire.ingress:1', 'relay.resync:1', 'liveness:1', 'hello.ok:1', 'wire.noseq:1'];
	/** Only a bundle that can read binary topic frames asks for them. */
	const BINARY = ['game.fanout:1', 'wire.id.batch:1'];

	it('reports status from a bundle that imports only status, and asks for no binary topic frames', async () => {
		const { report, text } = await run('status', `
			import { status } from 'svelte-adapter-uws/client';
			const seen = [];
			status.subscribe((value) => seen.push(value));
			const sock = sockets[0];
			open(sock);
			// Frames for the topic plane arrive and are dropped without error.
			frame(sock, { topic: 'room', event: 'message', data: 1, seq: 1, epoch: 17 });
			frame(sock, { type: 'batch', events: [{ topic: 'room', event: 'message', data: 2 }] });
			frame(sock, { type: 'lease-ok' });
			frame(sock, { type: 'lease', count: 8, ttlMs: 1000 });
			frame(sock, { type: 'wire-id', topic: 'room', id: 1 });
			binary(sock, [3, 1, 1, 0, 9]);
			sock.readyState = 3;
			sock.onclose({ code: 4401, reason: 'denied' });
			report({ seen, caps: hello(sock), url: sock.url });
		`);
		expect(text).not.toContain('subscribe-batch');
		expect(text).not.toContain('client.message.overloaded');
		expect(text).not.toContain('client.connection.revoked');
		expect(text).not.toContain('client.ingress.available');
		expect(text).not.toContain('permanently closed (code');
		expect(text).not.toContain('svti.me/send-dropped');
		expect(report.caps).toEqual(CAPS);
		expect(report.url).toBe('ws://app.test/ws');
		expect(report.seen).toEqual(['connecting', 'open', 'failed']);
	});

	it('keeps diagnostic events when an application connects with debugging enabled', async () => {
		const { report } = await run('debug-client', `
			import { connect } from 'svelte-adapter-uws/client';
			const events = [];
			const { log, warn } = console;
			console.log = console.warn = (line, ...args) => {
				if (line.startsWith('[lantean/diagnostic ')) {
					const record = JSON.parse(line.slice(line.indexOf('{')));
					events.push([record.event, record.attributes]);
				} else if (line.startsWith('[ws] permanently closed') || line.startsWith('[ws] send dropped')) {
					events.push([line, ...args]);
				}
			};
			const connection = connect({ debug: true });
			const socket = sockets[0];
			open(socket);
			frame(socket, { type: 'ingress-ok' });
			frame(socket, { type: 'message-overloaded', scope: 'connection', reason: 'queue_full', retryAfterMs: 200 });
			socket.onclose({ code: 4403, reason: 'removed' });
			connection.send('after close');
			Object.assign(console, { log, warn });
			report(events);
		`);
		expect(report).toEqual([
			['client.ingress.available', null],
			['client.message.overloaded', { scope: 'connection', reason: 'queue_full', retryAfterMs: 200 }],
			['[ws] permanently closed (code 4403)'],
			['client.connection.revoked', { code: 4403, reason: 'removed' }],
			['[ws] send dropped (not connected):', 'after close', 'https://svti.me/send-dropped']
		]);
	});

	it('decodes frames for a sink codec registered next to status, with nothing else imported', async () => {
		const { report } = await run('sink', `
			import { registerWireCodec, status } from 'svelte-adapter-uws/client';
			const applied = [];
			registerWireCodec('__sink:', {
				capability: 'sink.test:1',
				sink: true,
				decode(payload, state, schemaVersion, seq, topic) { applied.push({ topic, seq, schemaVersion, payload: Array.from(payload) }); }
			});
			status.subscribe(() => {});
			const sock = sockets[0];
			open(sock);
			frame(sock, { type: 'wire-id', topic: '__sink:doc', id: 7 });
			binary(sock, [4, 2, 7, 5, 17, 1, 2, 3]);
			report({ applied, caps: hello(sock) });
		`);
		expect(report.caps).toEqual([...CAPS, ...BINARY, 'sink.test:1']);
		expect(report.applied).toEqual([{ topic: '__sink:doc', seq: 5, schemaVersion: 2, payload: [1, 2, 3] }]);
	});

	it('sends and answers requests over the core connection without a topic plane', async () => {
		const { report, text } = await run('core', `
			import { connectCore } from 'svelte-adapter-uws/client';
			const core = connectCore({ url: 'ws://app.test/rpc' });
			const statuses = [];
			core.status.subscribe((value) => statuses.push(value));
			core.onRequest((event, value) => ({ event, value }));
			const sock = sockets[0];
			core.sendQueued({ type: 'queued' });
			open(sock);
			const sent = core.send({ type: 'direct' });
			const serialized = core.sendSerialized('{"type":"serialized"}');
			frame(sock, { type: 'request', event: 'confirm', data: 42, ref: '1' });
			await tick();
			core.close();
			report({ statuses, url: sock.url, same: sockets.length === 1, sent, serialized, frames: sock.sent.map(JSON.parse) });
		`);
		expect(text).not.toContain('subscribe-batch');
		expect(report).toMatchObject({
			statuses: ['connecting', 'open', 'failed'],
			url: 'ws://app.test/rpc',
			same: true,
			sent: true,
			serialized: true,
			frames: [
				{ type: 'hello', caps: CAPS },
				{ type: 'queued' },
				{ type: 'direct' },
				{ type: 'serialized' },
				{ type: 'reply', ref: '1', data: { event: 'confirm', value: 42 } }
			]
		});
	});

	it('attaches dynamically imported topics to the same core socket', async () => {
		const { report } = await run('late-topics', `
			import { connectCore } from 'svelte-adapter-uws/client/core';
			const core = connectCore();
			const sock = sockets[0];
			open(sock);
			const onBeforeImport = typeof core.on;
			frame(sock, { type: 'wire-id', topic: 'room', id: 4 });
			const { connect, on } = await import('svelte-adapter-uws/client');
			const events = [];
			on('room').subscribe((value) => { if (value) events.push(value.data); });
			await tick();
			frame(sock, { topic: 'room', event: 'message', data: 'attached' });
			binary(sock, ${JSON.stringify(Array.from(buildBinaryGenerationFrame(1, 4, 3, 17, encodeValue(['message', 'remembered id']))))});
			report({ same: connect() === core, count: sockets.length, onBeforeImport, subscription: sock.sent.map(JSON.parse).find((msg) => msg.type === 'subscribe'), events });
		`, true);
		expect(report).toEqual({
			same: true,
			count: 1,
			onBeforeImport: 'undefined',
			subscription: { type: 'subscribe', topic: 'room', ref: 1 },
			events: ['attached', 'remembered id']
		});
	});

	it('subscribes and delivers from a bundle that imports only on', async () => {
		const { report } = await run('on', `
			import { on } from 'svelte-adapter-uws/client';
			const events = [];
			const room = on('room');
			const sock = sockets[0];
			open(sock);
			room.subscribe((value) => { if (value) events.push([value.event, value.data, value.seq ?? null, value.epoch]); });
			await tick();
			frame(sock, { topic: 'room', event: 'message', data: 'a', seq: 1, epoch: 17 });
			frame(sock, { type: 'batch', events: [{ topic: 'room', event: 'message', data: 'b', seq: 2, epoch: 17 }] });
			// The binary game lane: a value-codec [event, data] payload on an announced id.
			frame(sock, { type: 'wire-id', topic: 'room', id: 4 });
			binary(sock, ${JSON.stringify(Array.from(buildBinaryGenerationFrame(1, 4, 3, 17, encodeValue(['message', 'c']))))});
			report({ events, subscribe: sock.sent.filter((m) => typeof m === 'string' && m.includes('"subscribe"')).map((m) => JSON.parse(m)) });
		`);
		expect(report.subscribe).toEqual([{ type: 'subscribe', topic: 'room', ref: 1 }]);
		expect(report.events).toEqual([['message', 'a', 1, 17], ['message', 'b', 2, 17], ['message', 'c', 3, 17]]);
	});

	it('gives connect() the whole connection surface through a namespace import', async () => {
		const { report } = await run('namespace', `
			import * as client from 'svelte-adapter-uws/client';
			const connection = client.connect({ url: 'ws://app.test/live' });
			const surface = ['on', 'subscribe', 'unsubscribe', 'events', 'send', 'sendQueued', 'sendSerialized', 'onRequest', 'close', '_onLeaseDegraded', '_onEvent', '_release']
				.filter((key) => connection[key] === undefined);
			const statuses = [];
			client.status.subscribe((value) => statuses.push(value));
			const sock = sockets[0];
			open(sock);
			const seen = [];
			connection.on('feed').subscribe((value) => { if (value) seen.push(value.data); });
			await tick();
			frame(sock, { topic: 'feed', event: 'item', data: 42 });
			report({ missing: surface, statuses, seen, caps: hello(sock) });
		`);
		expect(report.missing).toEqual([]);
		expect(report.statuses).toEqual(['connecting', 'open']);
		expect(report.seen).toEqual([42]);
		expect(report.caps).toEqual([...CAPS, ...BINARY]);
	});

	it('shows the topics of the server as JSON, and reads binary frames too once the full client is there', async () => {
		const page = (/** @type {string} */ more) => `
			import { getSendConnection, withManagedTopics } from 'svelte-adapter-uws/client/core';
			const connection = withManagedTopics(getSendConnection());
			const sock = sockets[0];
			const seen = [];
			connection.onManaged('room').subscribe((value) => { if (value) seen.push(value); });
			${more}
			open(sock);
			frame(sock, { type: 'hello-ok', unsubscribeBatch: true, lease: { count: 8, ttlMs: 1000 } });
			frame(sock, { topic: 'room', event: 'message', data: 1, seq: 1, epoch: 17 });
			frame(sock, { type: 'batch', topic: 'room', event: 'message', events: [{ data: 2 }] });
			frame(sock, { type: 'wire-id', topic: 'room', id: 7, cap: 'game.fanout:1' });
			binary(sock, ${JSON.stringify(Array.from(buildBinaryGenerationFrame(1, 7, 2, 17, encodeValue(['message', 3]))))});
			frame(sock, { topic: 'room', event: 'message', data: 4 });
			report({ seen, caps: hello(sock) });
		`;
		const json = await run('managed', page(''));
		expect(json.report.caps).toEqual(CAPS);
		expect(json.report.seen).toEqual([{ topic: 'room', event: 'message', data: 1, seq: 1, epoch: 17 }, { topic: 'room', event: 'message', data: 2 }, { topic: 'room', event: 'message', data: 4 }]);
		const both = await run('managed-and-own', page(`const { on } = await import('svelte-adapter-uws/client'); on('other');`), true);
		expect(both.report.caps).toEqual([...CAPS, ...BINARY]);
		expect(both.report.seen.map((value) => value.data)).toEqual([1, 2, 3, 4]);
	});
});
