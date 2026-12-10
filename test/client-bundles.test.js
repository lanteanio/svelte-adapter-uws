// The browser client ships inside every application bundle that imports it,
// so what a bundler keeps from it is part of its contract. These tests bundle
// the package the way an application's production build does - minified ESM
// for the browser, tree-shaken, `svelte` left to the application - and pin
// three things:
//
//   1. the brotli size of each entry an application typically writes, against
//      a recorded budget;
//   2. that an entry which never opens a connection carries none of it, one
//      which never touches a topic carries none of the topic plane, and no
//      bundle carries the server's observability manifest;
//   3. that every trimmed bundle still works: run as a program, each one
//      opens its connection, speaks the same hello, and delivers what its
//      imports promise - including a sink codec that is the only thing an
//      application imports besides `status`.
//
// The `sideEffects` declaration in package.json is checked here too: every
// module it leaves out must have no top-level code a bundler would keep.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { build } from 'esbuild';
import { parse } from 'acorn';
import { afterAll, describe, expect, it } from 'vitest';
import { buildBinaryFrame } from '../src/runtime/wire.js';
import { encodeValue } from '../src/runtime/wire-value.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

/** Build the same sources with the transport seam restored to WebSocket-only code. */
function webSocketOnlySource(file) {
	let source = readFileSync(file, 'utf8');
	const replace = (needle, replacement) => {
		assert(source.includes(needle), `${file}: missing control needle ${JSON.stringify(needle)}`);
		source = source.replaceAll(needle, replacement);
	};
	if (file.endsWith('client-connection.js')) {
		replace('const SOCKET_CONNECTING = 0;\nexport const SOCKET_OPEN = 1;\n', '');
		replace(', openTransport = (url) => new WebSocket(url), helloCaps = buildHelloCaps)', ')');
		replace('openTransport(targetUrl)', 'new WebSocket(targetUrl)');
		replace('caps: helloCaps()', 'caps: buildHelloCaps()');
		replace('SOCKET_CONNECTING', 'WebSocket.CONNECTING');
		replace('SOCKET_OPEN', 'WebSocket.OPEN');
	} else if (file.endsWith('client-ingress.js')) {
		replace("import { SOCKET_OPEN } from './client-connection.js';\n", '');
		replace('SOCKET_OPEN', 'WebSocket.OPEN');
	} else {
		replace('import { SOCKET_OPEN, singleton,', 'import { singleton,');
		replace('SOCKET_OPEN', 'WebSocket.OPEN');
	}
	return source;
}

/**
 * Bundle one application entry the way the size figures are quoted: minified
 * ESM for the browser, `svelte` external, brotli at Node's default quality.
 * @param {string} contents
 * @param {boolean} [splitting]
 * @param {Record<string, string>} [define]
 * @param {boolean} [webSocketControl]
 */
async function bundleForBrowser(contents, splitting = false, define, webSocketControl = false) {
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
		logLevel: 'silent',
		...(webSocketControl ? { plugins: [{
			name: 'websocket-only-control',
			setup(build) {
				build.onLoad({ filter: /client-(?:connection|ingress|topics)\.js$/ }, (args) => ({
					contents: webSocketOnlySource(args.path),
					loader: 'js'
				}));
			}
		}] } : {})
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
		const inputsOf = (files) => [...files].flatMap((file) => Object.keys(outputs[file].inputs));
		return {
			raw: files.reduce((total, file) => total + file.contents.length, 0),
			brotli: files.reduce((total, file) => total + brotliCompressSync(file.contents).length, 0),
			inputs: inputsOf(eager),
			lazyInputs: inputsOf(Object.keys(outputs).filter((file) => !eager.has(file)))
		};
	}
	const bytes = result.outputFiles[0].contents;
	const output = Object.values(result.metafile.outputs)[0];
	/** @type {Record<string, number>} */
	const modules = {};
	for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
		if (bytesInOutput > 0) modules[file.replaceAll('\\', '/')] = bytesInOutput;
	}
	return {
		text: result.outputFiles[0].text,
		raw: bytes.length,
		brotli: brotliCompressSync(bytes).length,
		inputs: Object.keys(result.metafile.inputs).map((file) => file.replaceAll('\\', '/')),
		modules
	};
}

const ENTRIES = {
	status: "import { status } from 'svelte-adapter-uws/client'; globalThis.keep = [status];",
	connect: "import { connect } from 'svelte-adapter-uws/client'; globalThis.keep = [connect];",
	connectCore: "import { connectCore } from 'svelte-adapter-uws/client'; globalThis.keep = [connectCore];",
	on: "import { on } from 'svelte-adapter-uws/client'; globalThis.keep = [on];",
	crud: "import { crud } from 'svelte-adapter-uws/client'; globalThis.keep = [crud];",
	// svelte-realtime's shape: a namespace import whose members are read statically.
	'namespace connect + status': "import * as client from 'svelte-adapter-uws/client'; globalThis.keep = [client.connect, client.status];",
	full: "export * from 'svelte-adapter-uws/client';"
};

// Brotli bytes recorded for each entry (esbuild 0.28.1, pinned by the
// lockfile, so the figures are deterministic). A bundle must stay within
// HEADROOM_BYTES of its record in either direction: growing past it is a
// decision to take on purpose, and shrinking past it means the record is
// stale - lower it in the same change so the saving cannot quietly erode later.
const HEADROOM_BYTES = 100;
// Includes callback containment, negotiated ingress refusal, compact wire bounds,
// subscribe-ack hooks for ordered replay recovery, the per-attempt resolveUrl provider,
// seq.epoch:1 per-frame replay generation decoding and cursor pairing, canonical 8-byte
// varint bounds, per-wireId codec/topic-metadata caching, subscriber-gated eventsStore,
// wire-id.cap / welcome.maxPayloadLength / serverCaps extensibility, CRDT binary
// upstream ingress, presence.protocol:2 client capability negotiation,
// wire-value v2 compact inline/f32/bytes tags, the coalesced hello-ok reply,
// wire-id-batch and wire-id-retire decoding, batch.hoist:1 topic/event filling,
// and unsubscribe-batch coalescing. status and connectCore link no topic plane
// but still carry the connection core's hello-ok branch (baseEpochMs anchor,
// ingress and liveness confirmation), the hoisted batch demux and three more
// hello tokens; wire-id-batch decoding and unsubscribe coalescing live in the
// topic plane.
// Folding the duplicated ingress and liveness confirmation paths into shared
// helpers saves about 215 raw bytes but no Brotli bytes, so they stay inline.
// The negotiated zero-seq layout (wire.noseq:1 and the hello-ok noSeq answer), the
// rule that keeps type-carrying data envelopes on the data path, and flushing held
// unsubscribes before every later membership-relevant frame add 30 to 139 brotli
// bytes per entry over the previous record.
const RECORDED = {
	status: 5800,
	connect: 12415,
	connectCore: 7187,
	on: 11045,
	crud: 11700,
	'namespace connect + status': 12617,
	full: 14806
};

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
		for (const module of ['src/plugins/cursor/canvas-fallback.js', 'src/plugins/cursor/render/webgl2.js',
			'src/plugins/smooth/clock.js', 'src/plugins/smooth/interpolate.js']) {
			expect(bundle.inputs).not.toContain(module);
			expect(bundle.lazyInputs).toContain(module);
		}
	});
});

const RPC_IMPORTS = "import { connectCore, status, failure, overloads, revoked, onRequest } from 'svelte-adapter-uws/client'; globalThis.keep = [connectCore, status, failure, overloads, revoked, onRequest];";
const PLUGIN_BROTLI = {
	'presence/client': 11978,
	'replay/client': 11763,
	'crdt/client': 6675,
	'crdt/channel': 36761,
	'cursor/client': 18920,
	'smooth/client': 24668
};

describe('browser client bundle size', () => {
	for (const [name, contents] of Object.entries(ENTRIES)) {
		it(`keeps "${name}" within ${HEADROOM_BYTES} brotli bytes of ${RECORDED[name]}`, async () => {
			const bundle = await bundleForBrowser(contents);
			const measured = `${name}: ${bundle.raw} raw / ${bundle.brotli} brotli, recorded ${RECORDED[name]}`;
			expect(bundle.brotli, `${measured}; over budget`).toBeLessThanOrEqual(RECORDED[name] + HEADROOM_BYTES);
			expect(bundle.brotli, `${measured}; smaller than recorded, update the record`).toBeGreaterThanOrEqual(RECORDED[name] - HEADROOM_BYTES);
		});
	}
	it('adds no Brotli bytes to ordinary entries beyond the pre-WebTransport control', async () => {
		for (const [name, contents] of Object.entries(ENTRIES)) {
			const actual = await bundleForBrowser(contents);
			const control = await bundleForBrowser(contents, false, undefined, true);
			const measured = `${name}: ${actual.raw} raw / ${actual.brotli} brotli; control ${control.raw} raw / ${control.brotli} brotli`;
			if (process.env.CLIENT_BUNDLE_REPORT === '1') console.log(measured);
			expect(control.text, `${name}: control did not remove the transport seam`).not.toBe(actual.text);
			// The transport seam keeps minified raw output strictly smaller than the
			// WebSocket-only control (~220-310 raw bytes); allow bounded Brotli-11
			// dictionary jitter when unrelated wire/codec code shifts symbol frequencies.
			expect(actual.raw, measured).toBeLessThanOrEqual(control.raw);
			expect(actual.brotli, measured).toBeLessThanOrEqual(control.brotli + 64);
		}
	});

	for (const [name, recorded] of Object.entries(PLUGIN_BROTLI)) {
		it(`keeps "${name}" within ${HEADROOM_BYTES} brotli bytes of ${recorded}`, async () => {
			const contents = 'export * from ' + JSON.stringify(pkg.name + '/plugins/' + name) + ';';
			const { raw, brotli } = await bundleForBrowser(contents, name === 'cursor/client');
			const measured = `${name}: ${raw} raw / ${brotli} brotli, recorded ${recorded}`;
			expect(brotli, `${measured}; over budget`).toBeLessThanOrEqual(recorded + HEADROOM_BYTES);
			expect(brotli, `${measured}; smaller than recorded, update the record`).toBeGreaterThanOrEqual(recorded - HEADROOM_BYTES);
		});
	}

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

	it('leaves the server observability manifest and formatter out of every entry', async () => {
		for (const [name, contents] of Object.entries(ENTRIES)) {
			const { modules } = await bundleForBrowser(contents);
			for (const file of Object.keys(modules)) {
				expect(file, name).not.toMatch(/runtime\/(observability-manifest|diagnostic-format|transport-metrics)\.js$/);
			}
		}
	});

	it('leaves server-only modules out of client and plugin bundles', async () => {
		const subpaths = Object.keys(pkg.exports).filter((subpath) => subpath.endsWith('/client')
			|| subpath.startsWith('./client/') || subpath === './plugins/crdt/channel' || subpath === './plugins/cursor/store');
		for (const subpath of subpaths) {
			const contents = 'export * from ' + JSON.stringify(pkg.name + subpath.slice(1));
			const { inputs, modules } = await bundleForBrowser(contents);
			const names = Object.keys(modules);
			for (const internal of ['ws-symbols', 'subscription-topics', 'topic']) {
				expect(names, subpath).not.toContain('src/runtime/utils/' + internal + '.js');
			}
			if (subpath === './plugins/smooth/client') {
				// Check the resolved graph even if tree shaking removes all encoder bytes.
				expect(inputs, subpath).not.toContain('src/plugins/smooth/cell-codec.js');
			}
		}
	});

	it('keeps the connection out of an entry that never opens one', async () => {
		const bundle = await bundleForBrowser("import { classifyCloseCode, nextReconnectDelay, setTopicManaged } from 'svelte-adapter-uws/client'; globalThis.keep = [classifyCloseCode, nextReconnectDelay, setTopicManaged];");
		expect(bundle.text).not.toContain('WebSocket');
		expect(bundle.text).not.toContain('hello');
		expect(bundle.brotli).toBeLessThan(1024);
	});

	it('carries no topic plane in an entry that never touches a topic', async () => {
		for (const contents of [
			ENTRIES.status,
			"import { ready, failure, denials, overloads, revoked, onRequest, bindIngress } from 'svelte-adapter-uws/client'; globalThis.keep = [ready, failure, denials, overloads, revoked, onRequest, bindIngress];"
		]) {
			const bundle = await bundleForBrowser(contents);
			expect(Object.keys(bundle.modules)).toContain('src/client-connection.js');
			expect(Object.keys(bundle.modules)).not.toContain('src/client-topics.js');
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

	it('keeps auth and binary writers out of a status-only bundle', async () => {
		const bundle = await bundleForBrowser(ENTRIES.status);
		expect(Object.keys(bundle.modules)).not.toContain('src/client-ingress.js');
		expect(Object.keys(bundle.modules)).not.toContain('src/runtime/wire.js');
		expect(bundle.text).not.toContain('auth-preflight');
	});

	it('keeps topics out of the core connection and a complete RPC-only import', async () => {
		for (const contents of [ENTRIES.connectCore, RPC_IMPORTS]) {
			const bundle = await bundleForBrowser(contents);
			expect(Object.keys(bundle.modules)).toContain('src/client-connection.js');
			expect(Object.keys(bundle.modules)).not.toContain('src/client-topics.js');
			expect(bundle.text).not.toContain('subscribe-batch');
			expect(bundle.text).not.toContain('wire-id');
		}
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
		for (const name of ['status', 'on', 'crud']) {
			const bundle = await bundleForBrowser(ENTRIES[name]);
			expect(bundle.text, name).not.toContain('url-provider');
			expect(bundle.text, name).not.toContain('resolveUrl');
			expect(bundle.text, name).not.toContain('auth-preflight');
		}
	});

	it('links the topic plane through every export that needs it', async () => {
		for (const name of ['connect', 'on', 'crud', 'lookup', 'latest', 'count', 'once', 'onDerived', 'registerWireCodec']) {
			const bundle = await bundleForBrowser(`import { ${name} } from 'svelte-adapter-uws/client'; globalThis.keep = [${name}];`);
			// Only the plane itself sends a subscribe-batch; client-topics.js can
			// be present for makeScan or managedTopics without the plane.
			expect(bundle.text, name).toContain('subscribe-batch');
		}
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

	it('leaves out only modules with no top-level code a bundler keeps', async () => {
		for (const file of undeclared) {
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
		}
	}, 15000);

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
		const open = (sock) => { sock.readyState = 1; sock.onopen(); };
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

	const CAPS = ['batch', 'batch.hoist:1', 'lease', 'wire.ingress:1', 'game.fanout:1', 'relay.resync:1', 'liveness:1', 'seq.epoch:1', 'hello.ok:1', 'wire.id.batch:1', 'wire.noseq:1'];

	it('reports status from a bundle that imports only status, with the full hello', async () => {
		const { report, text } = await run('status', `
			import { status } from 'svelte-adapter-uws/client';
			const seen = [];
			status.subscribe((value) => seen.push(value));
			const sock = sockets[0];
			open(sock);
			// Frames for the topic plane arrive and are dropped without error.
			frame(sock, { topic: 'room', event: 'message', data: 1, seq: 1 });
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
		expect(report.caps).toEqual(CAPS);
		expect(report.url).toBe('ws://app.test/ws');
		expect(report.seen).toEqual(['connecting', 'open', 'failed']);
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
			binary(sock, [3, 2, 7, 5, 1, 2, 3]);
			report({ applied, caps: hello(sock) });
		`);
		expect(report.caps).toEqual([...CAPS, 'sink.test:1']);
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
			binary(sock, ${JSON.stringify(Array.from(buildBinaryFrame(0, 4, 3, encodeValue(['message', 'remembered id']))))});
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
			room.subscribe((value) => { if (value) events.push([value.event, value.data, value.seq ?? null]); });
			await tick();
			frame(sock, { topic: 'room', event: 'message', data: 'a', seq: 1 });
			frame(sock, { type: 'batch', events: [{ topic: 'room', event: 'message', data: 'b', seq: 2 }] });
			// The binary game lane: a value-codec [event, data] payload on an announced id.
			frame(sock, { type: 'wire-id', topic: 'room', id: 4 });
			binary(sock, ${JSON.stringify(Array.from(buildBinaryFrame(0, 4, 3, encodeValue(['message', 'c']))))});
			report({ events, subscribe: sock.sent.filter((m) => typeof m === 'string' && m.includes('"subscribe"')).map((m) => JSON.parse(m)) });
		`);
		expect(report.subscribe).toEqual([{ type: 'subscribe', topic: 'room', ref: 1 }]);
		expect(report.events).toEqual([['message', 'a', 1], ['message', 'b', 2], ['message', 'c', 3]]);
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
		expect(report.caps).toEqual(CAPS);
	});
});
