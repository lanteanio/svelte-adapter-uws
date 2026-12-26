import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import YAML from 'yaml';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';
import { FIXTURE_VARIANTS, variantOut } from './fixture/variants.js';

const read = (relative) => readFileSync(fileURLToPath(new URL('../' + relative, import.meta.url)), 'utf8');
const unit = read('examples/deployment/svelte-adapter-uws.service');
const composeSource = read('examples/deployment/compose.yaml');
const compose = YAML.parse(composeSource);
const workflow = read('.github/workflows/test.yml');
const readme = read('README.md');
const pkg = JSON.parse(read('package.json'));

describe('external recovery deployment examples', () => {
	it('makes readiness, watchdog recovery, and termination grace explicit in systemd', () => {
		expect(unit).toMatch(/^Type=notify$/m);
		expect(unit).toMatch(/^NotifyAccess=all$/m);
		expect(unit).toMatch(/^TimeoutStartSec=90s$/m);
		expect(unit).toMatch(/^WatchdogSec=30s$/m);
		expect(unit).toMatch(/^Restart=on-failure$/m);
		expect(unit).toMatch(/^RestartSec=2s$/m);
		expect(unit).toMatch(/^KillSignal=SIGTERM$/m);
		expect(unit).toMatch(/^TimeoutStopSec=45s$/m);
	});

	it('runs the app without root rights under systemd, and the page creates the user', () => {
		const user = unit.match(/^User=(.+)$/m)[1];
		expect(user).not.toBe('root');
		expect(read('docs/deployment.md')).toMatch(new RegExp(`^useradd .* ${user}$`, 'm'));
	});

	it('opens one port for each container, to the machine itself only, and trusts the address it arrives from', () => {
		const [port, ...others] = compose.services.app.ports;
		expect(others).toEqual([]);
		expect(port.host_ip).toBe('127.0.0.1');
		const [first, last] = port.published.split('-').map(Number);
		expect(last - first + 1).toBe(compose.services.app.deploy.replicas);
		expect(compose.services.app.environment.TRUSTED_PROXIES).toBe('${TRUSTED_PROXIES:-' + compose.networks.default.ipam.config[0].gateway + '}');
	});

	it('makes restart, readiness, and termination grace explicit for containers', () => {
		const app = compose.services.app;
		expect(app.restart).toBe('unless-stopped');
		expect(app.stop_signal).toBe('SIGTERM');
		expect(app.stop_grace_period).toBe('45s');
		expect(app.healthcheck.test.join(' ')).toContain('/readyz');
		// Compose 5 takes deploy.restart_policy in place of `restart` and warns about it.
		expect(app.deploy).toEqual({ replicas: 4 });
	});

	it('prints no start command that keeps the stop signal in a shell', () => {
		const pages = ['README.md', ...readdirSync(new URL('../docs/', import.meta.url)).filter((name) => name.endsWith('.md')).map((name) => 'docs/' + name)];
		const commands = pages.flatMap((page) => read(page).split('\n').filter((line) => /(\b\w*sh"?,? *"?-c\b|^\s*(CMD|ENTRYPOINT)\s+[^[\s]).*\bnode build/.test(line)));
		expect(commands).not.toHaveLength(0);
		for (const command of commands) expect(command).toContain('exec node build');
	});

	it('ships the examples and links operators to them', () => {
		expect(pkg.files).toContain('examples');
		expect(readme).toContain('(./docs/deployment.md)');
		const guide = read('docs/deployment.md');
		expect(guide).toContain('(../examples/deployment/compose.yaml)');
		expect(guide).toContain('(../examples/deployment/svelte-adapter-uws.service)');
	});
});

(hasUWS ? describe : describe.skip)('the settings of the deployment examples', () => {
	// An app without an `upgrade` hook: it needs a fixed address to start at all.
	const variant = 'hookcrashpin';
	const prefix = FIXTURE_VARIANTS[variant].envPrefix;
	beforeAll(() => { expect(buildFixtureOnce(variant)).toBe(true); }, 400000);

	const examples = {
		systemd: Object.fromEntries([...unit.matchAll(/^Environment=([A-Z_]+)=(.*)$/gm)].map((match) => [match[1], match[2]])),
		compose: Object.fromEntries(Object.entries(compose.services.app.environment).map(([name, value]) =>
			[name, String(value).startsWith('${') ? { ORIGIN: 'https://example.com', TRUSTED_PROXIES: '127.0.0.1' }[name] : String(value)]))
	};

	it.each(Object.keys(examples))('%s: the app gets ready and takes a form and a WebSocket from the proxy', async (name) => {
		const port = await freePort();
		const env = { ...process.env };
		for (const key of Object.keys(env)) if (key.startsWith(prefix) || EVAL_TIME_ENV.includes(key)) delete env[key];
		for (const [key, value] of Object.entries(examples[name])) env[key === 'NODE_ENV' ? key : prefix + key] = value;
		env[prefix + 'PORT'] = String(port);
		const app = spawn(process.execPath, [fileURLToPath(new URL(`./fixture/${variantOut(variant)}/index.js`, import.meta.url))], { env, windowsHide: true });
		try {
			let output = '';
			app.stdout.on('data', (chunk) => { output += chunk; });
			app.stderr.on('data', (chunk) => { output += chunk; });
			await vi.waitFor(async () => {
				expect(app.exitCode, output).toBe(null);
				expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
			}, { timeout: 30000, interval: 100 });

			const post = (origin) => new Promise((resolve, reject) => {
				http.request({ port, host: '127.0.0.1', path: '/ssr-echo', method: 'POST',
					headers: { host: 'example.com', origin, 'x-forwarded-for': '203.0.113.7', 'content-type': 'application/x-www-form-urlencoded' }
				}, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end('name=value');
			});
			const socket = (origin) => new Promise((resolve, reject) => {
				const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin, headers: { host: 'example.com' } });
				ws.on('open', () => { ws.terminate(); resolve('open'); });
				ws.on('unexpected-response', (_, res) => { ws.terminate(); resolve(res.statusCode); });
				ws.on('error', reject);
			});
			expect([await post('https://example.com'), await socket('https://example.com')]).toEqual([200, 'open']);
			expect([await post('https://other.example'), await socket('https://other.example')]).toEqual([403, 403]);
			const address = await fetch(`http://127.0.0.1:${port}/client-address`, { headers: { 'x-forwarded-for': '203.0.113.7' } });
			expect(await address.json()).toEqual({ address: '203.0.113.7' });
		} finally {
			app.kill('SIGKILL');
		}
	}, 60000);
});

describe('Linux external-respawner drill wiring', () => {
	it('has a dedicated Ubuntu job that runs the public drill command', () => {
		expect(pkg.scripts['drill:respawner']).toBe('node scripts/drill-respawner.js');
		expect(workflow).toMatch(/respawner-drill:\s*[\s\S]*?runs-on: ubuntu-latest[\s\S]*?run: npm run drill:respawner\n[\s\S]*?node scripts\/drill-respawner\.js --pid1\n/);
	});

	it('drives both clustered worker escalation and a direct primary kill', () => {
		const drill = read('scripts/drill-respawner.js');
		const supervisor = read('test/fixtures/external-respawner.mjs');
		expect(drill).toContain("CLUSTER_WORKERS: '2'");
		expect(drill).toContain("type: 'respawner-drill-wedge'");
		expect(drill).toContain("type: 'kill-primary'");
		expect(drill).toMatch(/generation === 3/);
		expect(supervisor).toContain("child?.kill('SIGKILL')");
	});
});
