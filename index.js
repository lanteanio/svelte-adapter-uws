import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { normalizeStaticHeaders } from './files/static-headers.js';
import { rollup } from 'rollup';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';

const files = fileURLToPath(new URL('./files', import.meta.url).href);

// Empty default WebSocket handler - subscribe/unsubscribe is handled
// by handler.js for ALL messages regardless of user handler.
const DEFAULT_WS_HANDLER = '// Built-in: subscribe/unsubscribe handled by the runtime\n';

/**
 * Scan a bundled WS handler for `upgradeResponse(..., { 'set-cookie': ... })`
 * usage. Emits a warning at build time: a cookie on the 101 reaches the
 * browser only if every proxy in the path forwards the 101 unchanged, while a
 * cookie set on a normal HTTP response is handled by every proxy. The
 * recommended route is the `authenticate` hook.
 *
 * @param {string} source
 * @returns {boolean}
 */
function detectSetCookieOnUpgrade(source) {
	// Scan each upgradeResponse( call for a 'set-cookie' / "Set-Cookie" literal
	// inside its arguments. Works against bundler output (esbuild/rollup/Vite),
	// which preserves these as literals even after minification rewrites the
	// surrounding identifiers.
	const re = /upgradeResponse\s*\(/gi;
	let match;
	while ((match = re.exec(source)) !== null) {
		// Walk forward matching parens to find the end of the call
		let depth = 1;
		let i = match.index + match[0].length;
		let inStr = '';
		let esc = false;
		for (; i < source.length && depth > 0; i++) {
			const c = source[i];
			if (esc) { esc = false; continue; }
			if (inStr) {
				if (c === '\\') esc = true;
				else if (c === inStr) inStr = '';
				continue;
			}
			if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
			if (c === '(') depth++;
			else if (c === ')') depth--;
		}
		const args = source.slice(match.index + match[0].length, i - 1);
		if (/['"`]\s*set-cookie\s*['"`]/i.test(args)) return true;
	}
	return false;
}

/** @type {import('./index.js').default} */
export default function (opts = {}) {
	const { out = 'build', precompress = true, envPrefix = '', healthCheckPath = '/healthz' } = opts;
	const staticHeadersResult = normalizeStaticHeaders(opts.staticHeaders);

	// Normalize websocket config: true -> {}, false/undefined -> null
	const websocket =
		opts.websocket === true
			? {}
			: opts.websocket || null;

	return {
		name: 'adapter-uws',

		async adapt(builder) {
			const kitConfig = builder.config.paths ? builder.config : builder.config.kit;
			const kit3 = typeof builder.generateServerInstance === 'function';
			// Verify uWebSockets.js is installed - it's a native addon from GitHub,
			// so install failures are common and produce confusing runtime errors
			try {
				await import('uWebSockets.js');
			} catch {
				throw new Error(
					'Could not load uWebSockets.js. Make sure it is installed:\n' +
					'  npm install uNetworking/uWebSockets.js#v20.69.0\n\n' +
					'It is a native addon installed from GitHub (not npm) and may fail ' +
					'on some platforms. Check the uWebSockets.js README for details.'
				);
			}

			const tmp = builder.getBuildDirectory('adapter-uws');

			builder.rimraf(out);
			builder.rimraf(tmp);
			builder.mkdirp(tmp);

			builder.log.minor('Copying assets');
			builder.writeClient(`${out}/client${kitConfig.paths.base}`);
			builder.writePrerendered(`${out}/prerendered${kitConfig.paths.base}`);

			if (precompress) {
				builder.log.minor('Compressing assets');
				await Promise.all([
					builder.compress(`${out}/client`),
					builder.compress(`${out}/prerendered`)
				]);
			}

			builder.log.minor('Building server');

			builder.writeServer(tmp);

			if (kit3) {
				builder.generateServerInstance(`${tmp}/manifest.js`, { serverDirectory: tmp });
			} else {
				writeFileSync(`${tmp}/manifest.js`, [
					"import { Server } from './index.js';",
					`const manifest = ${builder.generateManifest({ relativePath: './' })};`,
					'export const server = new Server(manifest);'
				].join('\n\n'));
			}

			writeFileSync(
				`${tmp}/manifest.js`,
				[
					readFileSync(`${tmp}/manifest.js`, 'utf8'),
					`export const appPath = ${JSON.stringify(builder.getAppPath())};`,
					`export const prerendered = new Set(${JSON.stringify(builder.prerendered.paths)});`,
					`export const base = ${JSON.stringify(kitConfig.paths.base)};`
				].join('\n\n')
			);

			// Write the WebSocket handler module
			if (websocket) {
				// If the Vite plugin was used, ws-handler.js is already in the
				// writeServer output - built through the same Vite pipeline as
				// hooks.server.ts, with $lib/$env/$app resolved and shared modules.
				if (existsSync(`${tmp}/ws-handler.js`)) {
					builder.log.minor('WebSocket handler: built by Vite plugin');
				} else {
					// Vite plugin not installed - resolve handler ourselves
					let handlerFile = websocket.handler;

					if (!handlerFile) {
						const candidates = ['src/hooks.ws.js', 'src/hooks.ws.ts', 'src/hooks.ws.mjs'];
						for (const candidate of candidates) {
							if (existsSync(candidate)) {
								handlerFile = candidate;
								break;
							}
						}
					}

					if (handlerFile) {
						// Bundle through esbuild to resolve SvelteKit aliases and handle TS.
						// This is the fallback path - the Vite plugin is preferred because
						// it shares modules with the server bundle (no duplication).
						let esbuild;
						try {
							esbuild = await import('esbuild');
						} catch (error) {
							if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
							throw new Error('WebSocket handlers require the Vite plugin when esbuild is not installed. ' +
								"Add uws() from 'svelte-adapter-uws/vite' after sveltekit() in vite.config.js.", { cause: error });
						}
						const { loadEnv } = await import('vite');
						const libDir = path.resolve(kitConfig.files?.lib || 'src/lib');
						const publicPrefix = kitConfig.env?.publicPrefix ?? 'PUBLIC_';
						const allEnv = loadEnv('production', process.cwd(), '');
						const version = kitConfig.version?.name ?? '';

						const aliasMap = kit3 ? {} : { '$lib': libDir };
						const kitAliases = kitConfig.alias;
						if (kitAliases) {
							for (const [key, value] of Object.entries(kitAliases)) {
								if (kit3 && (key === '$lib' || key.startsWith('$lib/'))) continue;
								if (!(key in aliasMap)) {
									aliasMap[key] = path.resolve(value);
								}
							}
						}

						await esbuild.build({
							entryPoints: [path.resolve(handlerFile)],
							bundle: true,
							format: 'esm',
							platform: 'node',
							outfile: `${tmp}/ws-handler.js`,
							alias: aliasMap,
							packages: 'external',
							plugins: [{
								name: 'sveltekit-virtual-modules',
								setup(build) {
									if (kit3) {
										build.onResolve({ filter: /^\$lib(?:\/|$)/ }, (args) => {
											for (const [key, value] of Object.entries(kitAliases || {})) {
												const wildcard = key.endsWith('/*');
												const prefix = wildcard ? key.slice(0, -2) : key;
												const exact = args.path === prefix;
												const nested = args.path.startsWith(prefix + '/');
												if (wildcard) {
													if (!nested || args.path.length === prefix.length + 1) continue;
												} else if (!exact && (!nested || key + '/*' in kitAliases)) continue;
												const target = value.replaceAll('\\', '/').replace(/\/\*$/, '');
												return build.resolve(path.resolve(target, args.path.slice(prefix.length + 1)), {
													kind: args.kind, resolveDir: args.resolveDir
												});
											}
											throw new Error('SvelteKit 3 does not provide $lib automatically. Declare #lib imports in package.json and use file extensions.');
										});
									}
									build.onResolve({ filter: /^\$(env|app)\// }, (args) => ({
										path: args.path,
										namespace: 'sveltekit'
									}));
									build.onLoad({ filter: /.*/, namespace: 'sveltekit' }, (args) => {
										if (kit3) {
											throw new Error('SvelteKit 3 virtual imports in WebSocket handlers require the Vite plugin. ' +
												"Add uws() from 'svelte-adapter-uws/vite' after sveltekit() in vite.config.js.");
										}
										if (args.path === '$app/environment') {
											return { contents: `export const dev = false;\nexport const building = false;\nexport const version = ${JSON.stringify(version)};` };
										}
										const isPublic = args.path.includes('/public');
										const isStatic = args.path.includes('/static');
										if (!isStatic) {
											if (isPublic) {
												return { contents: `export const env = new Proxy(process.env, { get(t, k) { return typeof k === 'string' && k.startsWith(${JSON.stringify(publicPrefix)}) ? t[k] : undefined; }, ownKeys(t) { return Object.keys(t).filter(k => k.startsWith(${JSON.stringify(publicPrefix)})); }, has(t, k) { return typeof k === 'string' && k.startsWith(${JSON.stringify(publicPrefix)}) && k in t; }, getOwnPropertyDescriptor(t, k) { if (typeof k === 'string' && k.startsWith(${JSON.stringify(publicPrefix)}) && k in t) return { value: t[k], enumerable: true, configurable: true }; return undefined; } });` };
											}
											return { contents: 'export const env = process.env;' };
										}
										const entries = Object.entries(allEnv).filter(([k]) =>
											(isPublic ? k.startsWith(publicPrefix) : !k.startsWith(publicPrefix))
											&& /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k)
										);
										return { contents: entries.map(([k, v]) => `export const ${k} = ${JSON.stringify(v)};`).join('\n') || 'export {};' };
									});
								}
							}]
						});
						builder.log.minor(`WebSocket handler: ${handlerFile} (esbuild fallback)`);
						builder.log.warn(
							'Add the Vite plugin to share modules between hooks.ws and the server bundle:\n' +
							"  import uws from 'svelte-adapter-uws/vite';\n" +
							'  export default { plugins: [sveltekit(), uws()] };'
						);
					} else {
						// No handler found - use built-in default (subscribe/unsubscribe only)
						writeFileSync(`${tmp}/ws-handler.js`, DEFAULT_WS_HANDLER);
						builder.log.minor('WebSocket enabled (built-in handler)');
					}
				}
			} else {
				// No WebSocket - empty module
				writeFileSync(`${tmp}/ws-handler.js`, '// No WebSocket handler configured\n');
			}

			const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

			/** @type {Record<string, string>} */
			const input = {
				index: `${tmp}/index.js`,
				manifest: `${tmp}/manifest.js`,
				'ws-handler': `${tmp}/ws-handler.js`
			};

			if (builder.hasServerInstrumentationFile?.()) {
				input['instrumentation.server'] = `${tmp}/instrumentation.server.js`;
				if (kit3) {
					input['instrumentation-init'] = builder.createInstrumentationInitializer({
						outputDirectory: `${tmp}/instrumentation`,
						serverDirectory: tmp
					});
				}
			}

			// Include extra entry files written by Vite plugins (e.g. __live-registry.js).
			// Only picks up __-prefixed files to avoid bundling SvelteKit internals.
			const knownEntries = new Set(Object.values(input).map(f => path.basename(f)));
			/** @type {string[]} */
			const extraEntries = [];
			for (const file of readdirSync(tmp).sort()) {
				if (file.startsWith('__') && file.endsWith('.js') && !knownEntries.has(file)) {
					const name = file.replace(/\.js$/, '');
					input[name] = `${tmp}/${file}`;
					extraEntries.push(name);
				}
			}

			// Bundle the Vite output so that deployments only need
			// their production dependencies. Anything in devDependencies
			// will get included in the bundled code.
			const bundle = await rollup({
				input,
				external: [
					// dependencies could have deep exports, so we need a regex
					...Object.keys(pkg.dependencies || {}).map((d) => new RegExp(`^${d}(\\/.*)?$`)),
					// uWebSockets.js must stay external - it's a native addon
					/^uWebSockets\.js$/
				],
				plugins: [
					nodeResolve({
						preferBuiltins: true,
						exportConditions: ['node']
					}),
					commonjs({ strictRequires: true }),
					json()
				]
			});

			await bundle.write({
				dir: `${out}/server`,
				format: 'esm',
				sourcemap: true,
				chunkFileNames: 'chunks/[name]-[hash].js'
			});

			// WebSocket config - serialized as globals for the runtime template
			const wsPath = websocket?.path ?? '/ws';
			if (wsPath[0] !== '/') {
				throw new Error(
					`websocket.path must start with '/' - got '${wsPath}'. ` +
					`Use '/${wsPath}' instead.`
				);
			}
			const wsAuthPath = websocket?.authPath ?? '/__ws/auth';
			if (wsAuthPath[0] !== '/') {
				throw new Error(
					`websocket.authPath must start with '/' - got '${wsAuthPath}'. ` +
					`Use '/${wsAuthPath}' instead.`
				);
			}
			if (wsAuthPath === wsPath) {
				throw new Error(
					`websocket.authPath ('${wsAuthPath}') must differ from websocket.path ('${wsPath}').`
				);
			}
			const wsOpts = {
				// Default raised from 16 KB to 1 MB in 0.5. uWS's own
				// default is also 16 KB, which the adapter previously
				// matched - that was excessively conservative and forced
				// chunked-upload frameworks to use ~12 KB chunks (~9000
				// chunks for a 100 MB file). 1 MB handles typical app
				// payloads in a single frame without per-app tuning. DoS
				// exposure is bounded by `upgradeAdmission.maxConcurrent`
				// (connection count) and `maxBackpressure` (per-conn
				// outbound queue, also 1 MB), so per-frame cost stays
				// predictable. Apps that want a stricter cap can pin via
				// `websocket.maxPayloadLength` in the adapter options.
				maxPayloadLength: websocket?.maxPayloadLength ?? 1024 * 1024,
				idleTimeout: websocket?.idleTimeout ?? 120,
				maxBackpressure: websocket?.maxBackpressure ?? 1024 * 1024,
				sendPingsAutomatically: websocket?.sendPingsAutomatically ?? true,
				compression: websocket?.compression ?? false,
				allowedOrigins: websocket?.allowedOrigins ?? 'same-origin',
				upgradeTimeout: websocket?.upgradeTimeout ?? 10,
				upgradeRateLimit: websocket?.upgradeRateLimit ?? 10,
				upgradeRateLimitWindow: websocket?.upgradeRateLimitWindow ?? 10,
				upgradeAdmission: websocket?.upgradeAdmission,
				pressure: websocket?.pressure,
				// Wire-level subscribes to '__'-prefixed system topics
				// (e.g. '__signal:userId', '__rpc', plugin '__presence:*'
				// '__group:*' '__replay:*') are reserved for internal
				// framework / plugin use. Default off; set to `true` only
				// for advanced apps that intentionally let clients listen
				// on framework-internal channels.
				allowSystemTopicSubscribe: websocket?.allowSystemTopicSubscribe === true,
				// Wire-level subscribe topics default to printable ASCII
				// only (0x20-0x7E, minus the always-illegal `"` and `\\`).
				// This closes Unicode line separators, RTL override, and
				// the byte-order mark - all of which survive the wire
				// and surprise log dashboards / admin tools that render
				// topics back to a human. Apps that legitimately use
				// non-ASCII topic names can opt back in.
				allowNonAsciiTopics: websocket?.allowNonAsciiTopics === true,
				// CSRF defense for the `/__ws/auth` POST endpoint. By
				// default, the request must carry one of:
				//   - `x-requested-with: XMLHttpRequest`
				//   - `Sec-Fetch-Site: same-origin`
				//   - an `Origin` header matching `allowedOrigins`
				// Apps that need to accept this endpoint from native
				// (non-browser) clients without these headers can set
				// `authPathRequireOrigin: false` here.
				authPathRequireOrigin: websocket?.authPathRequireOrigin !== false,
				// BREACH defense: dynamic compression of credentialed
				// responses turns the response length into a side channel
				// that leaks any secret reflected alongside attacker
				// input. Compression is skipped on every request that
				// carries a `Cookie` or `Authorization` header. Apps that
				// have audited their reflected-input surface (random
				// per-response masking, no secrets reflected with attacker
				// input) can opt back in by setting
				// `compressCredentialedResponses: true`.
				compressCredentialedResponses: websocket?.compressCredentialedResponses === true,
				// When `allowedOrigins: 'same-origin'` is set without any
				// fronting trust to pin Host against (no ORIGIN env, no
				// HOST_HEADER env, no native TLS, no upgrade() hook), the
				// runtime refuses to start because the same-origin check
				// then compares two attacker-controlled headers and
				// trivially passes for any non-browser scripted client.
				// Apps that have audited this and want the previous
				// warn-only behavior can set
				// `unsafeSameOriginWithoutHostPin: true`.
				unsafeSameOriginWithoutHostPin: websocket?.unsafeSameOriginWithoutHostPin === true
			};

			// Scan the bundled WS handler for `upgradeResponse(..., { 'set-cookie': ... })`
			// and warn. A cookie on the 101 depends on every proxy in the path
			// forwarding the 101 unchanged; the `authenticate` hook sets it on a
			// normal HTTP response instead.
			if (websocket && existsSync(`${tmp}/ws-handler.js`)) {
				try {
					const handlerSrc = readFileSync(`${tmp}/ws-handler.js`, 'utf8');
					if (detectSetCookieOnUpgrade(handlerSrc)) {
						builder.log.warn(
							'[adapter-uws] Your upgrade() hook attaches Set-Cookie to the 101 response ' +
							'via upgradeResponse(). A cookie on the 101 reaches the browser only if ' +
							'every proxy between the browser and this server forwards the 101 unchanged.\n' +
							'\n' +
							'Migrate to the `authenticate` hook to refresh session cookies over a ' +
							'normal HTTP response that works behind every proxy:\n' +
							'\n' +
							'  export function authenticate({ cookies }) {\n' +
							"    const session = validateSession(cookies.get('session'));\n" +
							'    if (!session) return false;\n' +
							"    cookies.set('session', renewSession(session), { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });\n" +
							'  }\n' +
							'\n' +
							'Then opt in from the client: connect({ auth: true }).\n' +
							'This warning is safe to ignore if nothing in front of this server rewrites the 101.'
						);
					}
				} catch {
					// Scanner is best-effort; ignore IO errors
				}
			}

			if (staticHeadersResult.dropped.length) {
				builder.log.warn(
					'[adapter-uws] staticHeaders ignored: ' + staticHeadersResult.dropped.join(', ') + '. ' +
					'These transfer/caching/range headers are managed by the static file handler and cannot be overridden. ' +
					'Every other header is applied when its name is an RFC 9110 token and its value carries no control character.'
				);
			}

			builder.copy(files, out, {
				replace: {
					ENV: './env.js',
					HANDLER: './handler.js',
					EXTRA_ENTRIES: kit3 && extraEntries.length > 0 ? "await import('./extra-entries-bridge.js')" : '',
					MANIFEST: './server/manifest.js',
					SHIMS: './shims.js',
					WS_HANDLER: './server/ws-handler.js',
					ENV_PREFIX: JSON.stringify(envPrefix),
					PRECOMPRESS: JSON.stringify(precompress),
					STATIC_HEADERS: `JSON.parse(${JSON.stringify(JSON.stringify(staticHeadersResult.headers)).replace(/\//g, '\\u002f')})`,
					WS_ENABLED: JSON.stringify(!!websocket),
					WS_PATH: JSON.stringify(wsPath),
					WS_OPTIONS: JSON.stringify(wsOpts),
					WS_AUTH_PATH: JSON.stringify(wsAuthPath),
					HEALTH_CHECK_PATH: JSON.stringify(healthCheckPath)
				}
			});

			// Import discovered __-prefixed entries so they execute at startup
			if (extraEntries.length > 0) {
				const entryImports = extraEntries
					.map(name => `import './server/${name}.js';`)
					.join('\n');
				const indexPath = `${out}/index.js`;
				const indexContent = readFileSync(indexPath, 'utf8');
				if (kit3) {
					// Keep sibling imports in one module so their top-level awaits can
					// interleave, but evaluate the graph only after Kit initializes.
					writeFileSync(`${out}/extra-entries.js`, entryImports + '\n');
					writeFileSync(`${out}/extra-entries-bridge.js`,
						"import './_init.js';\nawait import('./extra-entries.js');\n");
				} else {
					writeFileSync(indexPath, entryImports + '\n' + indexContent);
				}
				builder.log.minor(`Extra entries: ${extraEntries.join(', ')}`);
			}

			if (builder.hasServerInstrumentationFile?.()) {
				builder.instrument?.({
					entrypoint: `${out}/index.js`,
					instrumentation: `${out}/server/instrumentation.server.js`,
					...(kit3 ? { initializer: `${out}/server/instrumentation-init.js` } : {}),
					module: {
						exports: ['host', 'port']
					}
				});
			}
		},

		supports: {
			read: () => true,
			instrumentation: () => true
		},

		emulate() {
			return {
				platform() {
					// Vite plugin sets this when installed. Wrap with a fresh
					// requestId per call - Kit invokes platform() once per
					// dev request, but without access to the request itself,
					// so X-Request-ID is not honoured in dev (production
					// reads the header).
					if (globalThis.__uws_dev_platform) {
						const clone = Object.create(globalThis.__uws_dev_platform);
						clone.requestId = randomUUID();
						return clone;
					}

					// No Vite plugin - if WebSocket isn't configured, that's fine
					if (!websocket) return undefined;

					// WebSocket IS configured but plugin is missing - return a
					// helpful proxy that throws only when actually used
					const msg =
						'WebSocket platform not available in dev. Add the Vite plugin to your vite.config.js:\n\n' +
						"  import uws from 'svelte-adapter-uws/vite';\n" +
						'  export default { plugins: [sveltekit(), uws()] };';
					return new Proxy(/** @type {any} */ ({}), {
						get(_, prop) {
							if (typeof prop === 'symbol' || prop === 'then') return undefined;
							throw new Error(msg);
						}
					});
				}
			};
		}
	};
}
