// Under an envPrefix the runtime reads only the prefixed variables, so every
// line that tells the operator what to set has to name the prefixed one. Each
// case boots the built entry of a prefixed fixture in its own process (these
// are module-eval and primary-boot paths an in-process import cannot reach
// twice) and asserts the text it prints.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EVAL_TIME_ENV, hasUWS, freePort } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { FIXTURE_VARIANTS, variantOut } from './fixture/variants.js';
import { bootViteDev } from './helpers/vite-dev.js';

const describeUWS = hasUWS ? describe : describe.skip;
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();
let dir;

/**
 * The built entry, behind a wrapper that turns a `shutdown` line on stdin into
 * SIGTERM, which is how a Windows child is asked to shut down gracefully.
 * @param {string} variant
 */
function entryFor(variant) {
	const file = path.join(dir, variant + '-entry.mjs');
	writeFileSync(file, [
		"process.stdin.on('data', (d) => { if (String(d).includes('shutdown')) process.emit('SIGTERM'); });",
		'process.stdin.unref();',
		`await import(${JSON.stringify(pathToFileURL(path.join(fixtureDir, variantOut(variant), 'index.js')).href)});`,
		''
	].join('\n'));
	return file;
}

/**
 * Boot `variant` with the given unprefixed settings, applied under the
 * variant's prefix. Resolves when the process exits, or when `until` appears
 * in its output (the process is then shut down or killed).
 * @param {string} variant
 * @param {Record<string, string>} settings
 * @param {{ until?: string, shutdown?: boolean }} [options]
 */
async function boot(variant, settings, { until, shutdown = false } = {}) {
	const prefix = FIXTURE_VARIANTS[variant].envPrefix ?? '';
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (prefix ? key.startsWith(prefix) : EVAL_TIME_ENV.includes(key)) delete env[key];
	delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
	if (env.NODE_ENV === 'test') delete env.NODE_ENV;
	const port = await freePort();
	Object.assign(env, { [prefix + 'HOST']: '127.0.0.1', [prefix + 'PORT']: String(port) });
	for (const [key, value] of Object.entries(settings)) env[prefix + key] = value;
	const proc = spawn(process.execPath, [entryFor(variant)], { cwd: fixtureDir, stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
	children.add(proc);
	return new Promise((resolve) => {
		let output = '';
		let asked = false;
		const deadline = setTimeout(() => {
			try { proc.kill('SIGKILL'); } catch { /* gone */ }
			resolve({ code: null, output: output + '\n[test deadline reached]' });
		}, 30000);
		const scan = (chunk) => {
			output += chunk.toString();
			if (until !== undefined && !asked && output.includes(until)) {
				asked = true;
				if (shutdown) proc.stdin.write('shutdown\n');
				else proc.kill('SIGKILL');
			}
		};
		proc.stdout.on('data', scan);
		proc.stderr.on('data', scan);
		proc.on('close', (code) => { clearTimeout(deadline); children.delete(proc); resolve({ code, output }); });
	});
}

beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'env-prefix-messages-')); });
afterEach(() => {
	for (const proc of children) { try { proc.kill('SIGKILL'); } catch { /* gone */ } }
	children.clear();
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describeUWS('runtime messages under envPrefix TEST_PROXY_', () => {
	beforeAll(() => { expect(buildFixtureOnce('hookcrashproxy')).toBe(true); }, 400000);

	it('names the prefixed origin settings in the boot warning', async () => {
		const { output } = await boot('hookcrashproxy', {}, { until: 'istening on' });
		expect(output).toContain('No TEST_PROXY_ORIGIN, TEST_PROXY_HOST_HEADER, or TEST_PROXY_PROTOCOL_HEADER configured.');
		expect(output).toContain('  TEST_PROXY_ORIGIN=https://example.com (behind a TLS proxy, with TEST_PROXY_ADDRESS_HEADER=x-forwarded-for and TEST_PROXY_TRUSTED_PROXIES=<proxy-ip>)');
		expect(output).toContain('  TEST_PROXY_SSL_CERT + TEST_PROXY_SSL_KEY for native TLS (no proxy needed)');
		expect(output).toContain('  TEST_PROXY_PROTOCOL_HEADER=x-forwarded-proto + TEST_PROXY_HOST_HEADER=x-forwarded-host (only for apps serving several host names behind a proxy that refuses every other host name; see docs/proxies.md)');
		expect(output.indexOf('  TEST_PROXY_ORIGIN=https://example.com')).toBeLessThan(output.indexOf('  TEST_PROXY_PROTOCOL_HEADER=x-forwarded-proto'));
		expect(output).not.toMatch(/flexible proxy/i);
	}, 40000);

	it.each([
		['the TLS pair error identifier', { SSL_CERT: 'cert.pem' }, '[ADAPTER-ERR-TLS-INCOMPLETE]'],
		['an incomplete TLS pair', { SSL_CERT: 'cert.pem' }, 'both TEST_PROXY_SSL_CERT and TEST_PROXY_SSL_KEY must be set.'],
		['the TLS half that is set', { SSL_CERT: 'cert.pem' }, '  TEST_PROXY_SSL_CERT: set'],
		['the TLS half that is missing', { SSL_CERT: 'cert.pem' }, '  TEST_PROXY_SSL_KEY: missing'],
		['a certificate pasted in place of its path', { SSL_CERT: '-----BEGIN CERTIFICATE-----\nMIIB', SSL_KEY: 'key.pem' }, 'TEST_PROXY_SSL_CERT cannot read the file it names (ENOENT). Set it to the path of a PEM file, not to the text.', 'MIIB'],
		['an empty CIDR prefix', { TRUSTED_PROXIES: '10.0.0.0/' }, 'TEST_PROXY_TRUSTED_PROXIES entry "10.0.0.0/" has an invalid prefix length'],
		['a separator-only TRUSTED_PROXIES', { TRUSTED_PROXIES: ' , ' }, 'TEST_PROXY_TRUSTED_PROXIES is set but names no address or range'],
		['an invalid XFF_DEPTH', { XFF_DEPTH: '0' }, "Invalid TEST_PROXY_XFF_DEPTH: '0'"],
		['an invalid BODY_SIZE_LIMIT', { BODY_SIZE_LIMIT: 'lots' }, "Invalid TEST_PROXY_BODY_SIZE_LIMIT: 'lots'"],
		['an invalid ORIGIN', { ORIGIN: 'ftp://example.com' }, "Invalid TEST_PROXY_ORIGIN: 'ftp://example.com'"],
		['an unparsable ORIGIN', { ORIGIN: 'not a url' }, "TEST_PROXY_ORIGIN must be a valid URL"],
		['a malformed TRUSTED_PROXIES entry', { TRUSTED_PROXIES: 'not-an-ip' }, 'TEST_PROXY_TRUSTED_PROXIES entry "not-an-ip" is not a valid'],
		['a TRUSTED_PROXIES prefix length out of range', { TRUSTED_PROXIES: '10.0.0.0/33' }, 'TEST_PROXY_TRUSTED_PROXIES entry "10.0.0.0/33" has an invalid prefix length'],
		['host aliases without an origin', { CANONICAL_HOST_ALIASES: 'www.example.com' }, 'TEST_PROXY_CANONICAL_HOST_ALIASES requires TEST_PROXY_ORIGIN to be'],
		['a malformed host alias', { ORIGIN: 'https://example.com', CANONICAL_HOST_ALIASES: 'www.example.com:' }, 'TEST_PROXY_CANONICAL_HOST_ALIASES must contain'],
		['a host alias naming the origin', { ORIGIN: 'https://example.com', CANONICAL_HOST_ALIASES: 'example.com' }, 'TEST_PROXY_CANONICAL_HOST_ALIASES must not include the canonical TEST_PROXY_ORIGIN authority.'],
		['a non-integer PORT', { PORT: 'eighty' }, 'TEST_PROXY_PORT must be a valid integer, got a string of 6 UTF-16 code units.', '"eighty"'],
		['a negative SHUTDOWN_TIMEOUT', { SHUTDOWN_TIMEOUT: '-1' }, 'TEST_PROXY_SHUTDOWN_TIMEOUT must be >= 0, got a number below 0.', 'got -1'],
		['an invalid CLUSTER_WORKERS', { CLUSTER_WORKERS: 'many' }, "[svelte-adapter-uws] Invalid CLUSTER_WORKERS value: 'a string of 4 UTF-16 code units'. Use a positive integer or 'auto' in TEST_PROXY_CLUSTER_WORKERS.", 'many'],
		['an invalid CLUSTER_MODE', { CLUSTER_WORKERS: '2', CLUSTER_MODE: 'bogus' }, "[svelte-adapter-uws] Invalid CLUSTER_MODE: 'bogus'. Use 'reuseport' or 'acceptor' in TEST_PROXY_CLUSTER_MODE."]
	])('refuses %s naming the prefixed setting', async (_name, settings, expected, omitted) => {
		const { code, output } = await boot('hookcrashproxy', settings);
		expect(code, output).not.toBe(0);
		expect(output).toContain(expected);
		if (omitted) expect(output).not.toContain(omitted);
	}, 40000);

	const flags = [
		['PROXY_PROTOCOL', 'proxyProtocol', false],
		['WS_DEBUG', 'wsDebug', false],
		['RESTART_ON_STATE_DIVERGENCE', 'restartOnStateDivergence', false],
		['SSL_WATCH', 'sslWatch', true]
	];

	// Import the built parser as well as booting each value in a fresh
	// process. Reaching the listener alone would miss a flipped setting.
	it.each([
		...flags.flatMap(([name, key, initial]) => [
			[name, '0', key, false],
			[name, '1', key, true],
			[name, '', key, initial],
			[name, String(initial), key, initial]
		]),
		...[
			['', 5000], ['0', 0], ['1', 1], ['0123', 123], ['1.5', 1],
			['12ms', 12], ['  +15 ', 15], ['0x10', 0], ['1e2', 1],
			['9007199254740992', 9007199254740992]
		].map(([value, expected]) => ['RECONNECT_DISPERSAL_MS', value, 'reconnectDispersalMs', expected])
	])('starts with %s=%j and preserves its published meaning', async (name, value, key, expected) => {
		const { output } = await boot('hookcrashproxy', { [name]: value }, { until: 'Listening on' });
		expect(output).toContain('Listening on');
		const { readBootSettings } = await import(pathToFileURL(path.join(fixtureDir, variantOut('hookcrashproxy'), 'env.js')).href);
		try {
			vi.stubEnv('TEST_PROXY_' + name, value);
			expect(readBootSettings()[key]).toBe(expected);
		} finally {
			vi.unstubAllEnvs();
		}
	}, 40000);

	// Each of these kept the default before and still does; the operator is told.
	it.each([
		...flags.flatMap(([name, key, initial]) => [String(!initial), 'yes', ' 12ms', 'private-value'].map(value => [name, value, key, initial])),
		...['true', 'false', 'yes', '-1', ' ', '9'.repeat(320), 'private-value']
			.map(value => ['RECONNECT_DISPERSAL_MS', value, 'reconnectDispersalMs', 5000])
	])('starts with %s=%j on the default and warns once', async (name, value, key, expected) => {
		const { output } = await boot('hookcrashproxy', { [name]: value }, { until: 'Listening on' });
		expect(output).toContain('Listening on');
		const setting = 'TEST_PROXY_' + name;
		const lines = output.split('\n').filter(line => line.includes(setting) && (line.includes('leaves the setting') || line.includes('Using 5000')));
		expect(lines, output).toHaveLength(1);
		if (name !== 'RECONNECT_DISPERSAL_MS') {
			expect(lines[0]).toContain(`leaves the setting ${expected ? 'on' : 'off'}`);
			expect(lines[0]).toContain(`${setting}=${expected ? '0 to turn it off' : '1 to turn it on'}`);
		}
		if (value === 'private-value') expect(output).not.toContain(value);
		const { readBootSettings } = await import(pathToFileURL(path.join(fixtureDir, variantOut('hookcrashproxy'), 'env.js')).href);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			vi.stubEnv(setting, value);
			expect(readBootSettings()[key]).toBe(expected);
		} finally {
			vi.unstubAllEnvs();
			warn.mockRestore();
		}
	}, 40000);

	it('uses defaults for absent settings and ignores unprefixed values', async () => {
		const { readBootSettings } = await import(pathToFileURL(path.join(fixtureDir, variantOut('hookcrashproxy'), 'env.js')).href);
		try {
			for (const [name] of flags) vi.stubEnv('TEST_PROXY_' + name, undefined);
			vi.stubEnv('TEST_PROXY_RECONNECT_DISPERSAL_MS', undefined);
			vi.stubEnv('WS_DEBUG', 'bare');
			expect(readBootSettings()).toEqual({
				proxyProtocol: false, wsDebug: false, restartOnStateDivergence: false,
				sslWatch: true, reconnectDispersalMs: 5000
			});
			for (const [name, key, initial] of flags) {
				for (const value of [' ', '0 ', '01', '2']) {
					vi.stubEnv('TEST_PROXY_' + name, value);
					expect(readBootSettings()[key], `${name}=${JSON.stringify(value)}`).toBe(initial);
				}
				vi.stubEnv('TEST_PROXY_' + name, undefined);
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('accepts explicit flag values and a zero reconnect window', async () => {
		const { output } = await boot('hookcrashproxy', {
			PROXY_PROTOCOL: '1', WS_DEBUG: '0', SSL_WATCH: '0',
			RESTART_ON_STATE_DIVERGENCE: '1', RECONNECT_DISPERSAL_MS: '0'
		}, { until: 'Listening on' });
		expect(output).toContain('Listening on');
	}, 40000);

	it('names the prefixed settings when reuseport cannot be used', async () => {
		const linux = process.platform === 'linux';
		const { code, output } = await boot('hookcrashproxy', { CLUSTER_WORKERS: '2', CLUSTER_MODE: 'reuseport', ...(linux ? { PORT: '0' } : {}) });
		expect(code, output).toBe(1);
		expect(output).toContain(linux
			? 'Set TEST_PROXY_PORT to a real port, or use TEST_PROXY_CLUSTER_MODE=acceptor.'
			: 'Remove TEST_PROXY_CLUSTER_MODE to use the default acceptor mode.');
	}, 40000);

	it('names the prefixed boot deadline when it is clamped', async () => {
		const { output } = await boot('hookcrashproxy', { CLUSTER_WORKERS: '2', CLUSTER_MODE: 'acceptor', WORKER_BOOT_TIMEOUT_MS: '1' }, { until: 'is below the' });
		expect(output).toContain('[primary] TEST_PROXY_WORKER_BOOT_TIMEOUT_MS=1ms is below the');
	}, 40000);

	it('names the prefixed shutdown budget when it is unbounded', async () => {
		const { code, output } = await boot('hookcrashproxy', { SHUTDOWN_TIMEOUT: '0' }, { until: 'istening on', shutdown: true });
		expect(code, output).toBe(0);
		expect(output).toContain('[svelte-adapter-uws] TEST_PROXY_SHUTDOWN_TIMEOUT=0: no shutdown budget');
	}, 40000);

	it('names the prefixed shutdown budget in the cluster primary', async () => {
		const { output } = await boot('hookcrashproxy', { CLUSTER_WORKERS: '2', CLUSTER_MODE: 'acceptor', SHUTDOWN_TIMEOUT: '0' }, { until: 'istening on', shutdown: true });
		expect(output).toContain('[primary] TEST_PROXY_SHUTDOWN_TIMEOUT=0: no shutdown budget');
	}, 40000);
});

describeUWS('cluster settings before and after primaryInit', () => {
	beforeAll(() => { expect(buildFixtureOnce('slowprimary')).toBe(true); }, 400000);

	it.each([
		['before', { PROXY_PROTOCOL: 'true' }],
		['by', { PRIMARY_INIT_PROXY_PROTOCOL: 'true' }]
	])('warns once about a flag set %s primaryInit and starts the workers', async (phase, settings) => {
		const { output } = await boot('slowprimary', {
			CLUSTER_WORKERS: '1', CLUSTER_MODE: 'acceptor', SLOW_PRIMARY_INIT_MS: '1', ...settings
		}, { until: 'istening on' });
		expect(output).toContain('istening on');
		const warned = output.indexOf('PROXY_PROTOCOL=true is not');
		expect(output.split('PROXY_PROTOCOL=true is not')).toHaveLength(2);
		expect(warned < output.indexOf('__PRIMARY_INIT_HOLDING__')).toBe(phase === 'before');
	}, 40000);
});

describeUWS('runtime messages under envPrefix TEST_PIN_', () => {
	beforeAll(() => { expect(buildFixtureOnce('hookcrashpin')).toBe(true); }, 400000);

	it('names the prefixed host pins when same-origin has none', async () => {
		const { code, output } = await boot('hookcrashpin', {});
		expect(code, output).not.toBe(0);
		expect(output).toContain('[ADAPTER-ERR-ORIGIN-HOST-PIN]');
		expect(output).toContain('no host pin is in place: TEST_PIN_ORIGIN env unset, TEST_PIN_HOST_HEADER env unset, no TEST_PIN_SSL_CERT/TEST_PIN_SSL_KEY for native TLS');
		expect(output).toContain('  - TEST_PIN_ORIGIN=https://example.com (behind a TLS proxy, with TEST_PIN_ADDRESS_HEADER=x-forwarded-for and TEST_PIN_TRUSTED_PROXIES=<proxy-ip>)');
		expect(output).toContain('  - TEST_PIN_SSL_CERT + TEST_PIN_SSL_KEY for native TLS (no proxy needed)');
		expect(output).toContain('  - TEST_PIN_PROTOCOL_HEADER=x-forwarded-proto + TEST_PIN_HOST_HEADER=x-forwarded-host (only for apps serving several host names behind a proxy that refuses every other host name; see docs/proxies.md)');
		expect(output.indexOf('  - TEST_PIN_ORIGIN=https://example.com')).toBeLessThan(output.indexOf('  - TEST_PIN_PROTOCOL_HEADER=x-forwarded-proto'));
		expect(output).not.toMatch(/flexible proxy/i);
	}, 40000);
});

describeUWS('runtime messages with default envPrefix', () => {
	beforeAll(() => { expect(buildFixtureOnce('default')).toBe(true); }, 400000);

	it('warns with unprefixed ORIGIN guidance and host-refusal requirement for HOST_HEADER', async () => {
		const { output } = await boot('default', {}, { until: 'istening on' });
		expect(output).toContain('No ORIGIN, HOST_HEADER, or PROTOCOL_HEADER configured.');
		expect(output).toContain('  ORIGIN=https://example.com (behind a TLS proxy, with ADDRESS_HEADER=x-forwarded-for and TRUSTED_PROXIES=<proxy-ip>)');
		expect(output).toContain('  SSL_CERT + SSL_KEY for native TLS (no proxy needed)');
		expect(output).toContain('  PROTOCOL_HEADER=x-forwarded-proto + HOST_HEADER=x-forwarded-host (only for apps serving several host names behind a proxy that refuses every other host name; see docs/proxies.md)');
		expect(output.indexOf('  ORIGIN=https://example.com')).toBeLessThan(output.indexOf('  PROTOCOL_HEADER=x-forwarded-proto'));
		expect(output).not.toMatch(/flexible proxy/i);
	}, 40000);
});

describe('dev server messages under an envPrefix', () => {
	const adapter = { name: 'adapter-uws', envPrefix: 'TEST_DEV_' };
	/** @param {string} key @param {string} value @param {() => Promise<unknown>} fn */
	async function withEnv(key, value, fn) {
		const before = process.env[key];
		process.env[key] = value;
		try { return await fn(); } finally {
			if (before === undefined) delete process.env[key];
			else process.env[key] = before;
		}
	}

	it('names the prefixed BODY_SIZE_LIMIT', async () => {
		await expect(withEnv('TEST_DEV_BODY_SIZE_LIMIT', 'lots', () => bootViteDev({ adapter })))
			.rejects.toThrow("Invalid TEST_DEV_BODY_SIZE_LIMIT: 'lots'");
	}, 60000);

	it('names the prefixed ORIGIN', async () => {
		await expect(withEnv('TEST_DEV_ORIGIN', 'ftp://example.com', () => bootViteDev({ adapter })))
			.rejects.toThrow("Invalid TEST_DEV_ORIGIN: 'ftp://example.com'");
	}, 60000);
});
