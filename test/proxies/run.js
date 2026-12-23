#!/usr/bin/env node
// Puts real proxies in front of the built fixture, configured with the blocks
// of docs/proxies.md, and checks each one from a visitor's side.
//
//   npm run test:proxies                 every proxy
//   npm run test:proxies -- nginx caddy  only those whose name starts so
//   npm run test:proxies -- two          the ones in front of two servers
//
// Needs Docker. Each proxy gets a network of its own. One container holds the
// site's address and network, and the app and the proxy join it, so the
// `127.0.0.1:3000` and `:443` of the documented blocks mean what they say.

import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse, stringify } from 'yaml';
import { buildFixture } from '../e2e/build-fixture.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const page = readFileSync(path.join(root, 'docs/proxies.md'), 'utf8');
const NODE_IMAGE = `node:${process.versions.node.split('.')[0]}-trixie-slim`;
const CERTS = '/etc/ssl/example.com';
const OLD_BUILD = 'build-proxies-old';

/** The code blocks of one section of the page, in order. */
function blocks(heading, language) {
	const section = page.split(/^## /m).find((part) => part.startsWith(heading + '\n'));
	if (!section) throw new Error(`docs/proxies.md has no section "${heading}"`);
	const found = [...section.matchAll(new RegExp('^```' + language + '\\n([\\s\\S]*?)^```', 'gm'))].map((match) => match[1]);
	if (found.length === 0) throw new Error(`docs/proxies.md, "${heading}": no ${language} block`);
	return found;
}

// The start command at the top of the page, as environment variables.
const APP_ENV = [...page.slice(0, page.indexOf('\n## ')).match(/^```bash\n([\s\S]*?)^```/m)[1].matchAll(/([A-Z_]+)=(\S+)/g)]
	.map((match) => `${match[1]}=${match[2]}`);

/** `text` with one part of it exchanged. A part that is not there is an error. */
function exchange(text, part, replacement) {
	const changed = text.replace(part, () => replacement);
	if (changed === text) throw new Error(`docs/proxies.md: nothing to replace with ${part}`);
	return changed;
}

const nginx = (tag) => ({
	image: `nginx:${tag}`,
	files: { '/etc/nginx/conf.d/example.com.conf': blocks('nginx', 'nginx')[0] },
	reload: ['nginx', '-s', 'reload']
});

const PROXIES = {
	'nginx-stable': nginx('stable'),
	'nginx-mainline': nginx('mainline'),
	caddy: {
		image: 'caddy:2',
		// Certificates come from Caddy itself. There is no public authority here,
		// so it signs them with its own.
		files: { '/etc/caddy/Caddyfile': '{\n\tlocal_certs\n}\n' + blocks('Caddy', 'caddyfile')[0] },
		authority: '/data/caddy/pki/authorities/local/root.crt',
		reload: ['caddy', 'reload', '--force', '--config', '/etc/caddy/Caddyfile']
	},
	apache: {
		image: 'httpd:2.4',
		// The image starts with every module off. The distributions switch them
		// on with the a2enmod line of the page.
		files: {
			'/usr/local/apache2/conf/example.com.conf': 'Listen 443\n'
				+ ['ssl', 'proxy', 'proxy_http'].map((name) => `LoadModule ${name}_module modules/mod_${name}.so\n`).join('')
				+ blocks('Apache', 'apache')[0]
		},
		command: ['httpd-foreground', '-c', 'Include conf/example.com.conf'],
		reload: ['httpd', '-c', 'Include conf/example.com.conf', '-k', 'graceful']
	},
	haproxy: {
		image: 'haproxy:lts',
		files: { '/usr/local/etc/haproxy/haproxy.cfg': blocks('HAProxy', 'haproxy')[0] },
		reload: 'USR2'
	},
	traefik: {
		image: 'traefik:3',
		files: Object.fromEntries(blocks('Traefik', 'yaml').map((text, i) => [['/etc/traefik/traefik.yml', '/etc/traefik/dynamic.yml'][i], text])),
		reload: (files) => {
			const file = files['/etc/traefik/dynamic.yml'];
			const config = parse(readFileSync(file, 'utf8'));
			const { http } = config;
			http.middlewares ??= {};
			http.middlewares.revision = { headers: { customResponseHeaders: { 'X-Proxy-Revision': 'second' } } };
			(http.routers.app.middlewares ??= []).push('revision');
			// Docker Desktop can miss host-side edits. Write to the watched
			// inode from Linux, keeping Traefik's own mount read-only.
			docker(['run', '--rm', '-i', '--network', 'none', '-v', `${file}:/dynamic.yml`,
				NODE_IMAGE, 'sh', '-c', 'cat > /dynamic.yml'], { input: stringify(config), stdio: 'pipe' });
		}
	}
};

// The same proxies in front of two servers, put together as the page says.
const TWO = 'Several servers';
const [upstream, assets] = blocks(TWO, 'nginx');
const nginxTwo = (tag) => ({
	...nginx(tag),
	files: {
		'/etc/nginx/conf.d/default.conf': upstream + exchange(exchange(blocks('nginx', 'nginx')[0], 'http://127.0.0.1:3000', 'http://app'), /\n}\n$/, '\n' + assets + '}\n')
	}
});
const [traefikStatic, traefikDynamic] = Object.keys(PROXIES.traefik.files);
Object.assign(PROXIES, Object.fromEntries(Object.entries({
	'two-nginx-stable': nginxTwo('stable'),
	'two-nginx-mainline': nginxTwo('mainline'),
	'two-caddy': { ...PROXIES.caddy, files: { '/etc/caddy/Caddyfile': '{\n\tlocal_certs\n}\n' + blocks(TWO, 'caddyfile')[0] } },
	'two-haproxy': { ...PROXIES.haproxy, files: { '/usr/local/etc/haproxy/haproxy.cfg': exchange(blocks('HAProxy', 'haproxy')[0], /^backend app\n[^]*/m, blocks(TWO, 'haproxy')[0]) } },
	'two-traefik': {
		...PROXIES.traefik,
		files: {
			[traefikStatic]: PROXIES.traefik.files[traefikStatic],
			[traefikDynamic]: stringify((({ http, ...rest }) => ({ ...rest, http: { ...http, ...parse(blocks(TWO, 'yaml')[0]).http } }))(parse(PROXIES.traefik.files[traefikDynamic])))
		}
	}
}).map(([name, proxy]) => [name, { ...proxy, servers: 2 }])));

const docker = (args, options = {}) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
const later = promisify(execFile);
const quietly = (args) => { try { docker(args); } catch { /* not there any more */ } };

try {
	docker(['version', '--format', '{{.Server.Version}}']);
} catch (error) {
	console.error(`test:proxies needs a running Docker, and "docker version" failed:\n${String(error.stderr || error.message).trim()}`);
	process.exit(1);
}

const wanted = process.argv.slice(2);
const names = Object.keys(PROXIES).filter((name) => wanted.length === 0 || wanted.some((prefix) => name.startsWith(prefix)));
if (names.length === 0) {
	console.error(`No proxy matches ${wanted.join(', ')}. Known: ${Object.keys(PROXIES).join(', ')}`);
	process.exit(1);
}

const work = mkdtempSync(path.join(tmpdir(), 'uws-proxies-'));
const tag = path.basename(work).toLowerCase();
const created = [];

function cleanUp() {
	for (const args of created.splice(0).reverse()) quietly(args);
	rmSync(work, { recursive: true, force: true });
	rmSync(path.join(root, 'test/fixture', OLD_BUILD), { recursive: true, force: true });
}
process.on('SIGINT', () => { cleanUp(); process.exit(130); });
process.on('SIGTERM', () => { cleanUp(); process.exit(143); });

/** A self-signed certificate, and the single file HAProxy wants. */
function certificate() {
	const dir = path.join(work, 'certs');
	mkdirSync(dir);
	docker(['run', '--rm', '-v', `${dir}:/out`, 'node:' + process.versions.node.split('.')[0] + '-trixie', 'sh', '-c',
		'openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=example.com -addext subjectAltName=DNS:example.com '
		+ '-keyout /out/key.pem -out /out/cert.pem 2>/dev/null && cat /out/cert.pem /out/key.pem > /out/example.com.pem && chmod a+r /out/*.pem']);
	return dir;
}

async function testProxy(name, certs) {
	const proxy = PROXIES[name];
	const id = `${tag}-${name}`;
	const container = (part) => `${id}-${part}`;
	const start = (part, args) => {
		created.push(['rm', '-f', '-v', container(part)]);
		docker(['run', '-d', '--name', container(part), ...args]);
	};
	docker(['network', 'create', id]);
	created.push(['network', 'rm', id]);

	start('site', ['--network', id, '--network-alias', 'example.com', NODE_IMAGE, 'sleep', 'infinity']);
	const site = ['--network', 'container:' + container('site')];
	// A Windows npm junction cannot resolve in the Linux container. Make the
	// checkout visible to the built fixture under its actual package name.
	const adapter = '/node_modules/svelte-adapter-uws';
	// Each server starts the build that its file names, so a restart can deploy.
	const apps = Array.from({ length: proxy.servers ?? 1 }, (_, i) => {
		const app = { part: i ? 'app-' + (i + 1) : 'app', port: 3000 + i, build: path.join(work, `${name}-build-${i}`) };
		writeFileSync(app.build, proxy.servers ? OLD_BUILD : 'build');
		const env = [...APP_ENV, `PORT=${app.port}`, ...(proxy.servers ? [page.match(/SHUTDOWN_DELAY_MS=\d+/)[0]] : [])];
		start(app.part, [...site, '--init', '-v', `${root}:${adapter}:ro`, '-v', `${app.build}:/build:ro`, '-w', `${adapter}/test/fixture`,
			...env.flatMap((entry) => ['-e', entry]), NODE_IMAGE, 'sh', '-c', 'exec node "$(cat /build)"']);
		return app;
	});

	const files = {};
	const mounts = Object.entries(proxy.files).flatMap(([target, text], i) => {
		const file = path.join(work, `${name}-${i}`);
		files[target] = file;
		writeFileSync(file, text);
		return ['-v', `${file}:${target}:ro`];
	});
	start('proxy', [...site, ...mounts, '-v', `${certs}:${CERTS}:ro`, '-v', `${certs}:/etc/haproxy/certs:ro`, proxy.image, ...(proxy.command ?? [])]);

	let authority = path.join(certs, 'cert.pem');
	if (proxy.authority) {
		authority = path.join(work, `${name}-authority.pem`);
		for (let i = 0; ; i++) {
			try {
				writeFileSync(authority, docker(['exec', container('proxy'), 'cat', proxy.authority]));
				break;
			} catch (error) {
				if (i === 60) throw new Error(`${name} made no certificate authority: ${error.stderr}`);
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
		}
	}

	const actions = {
		'reload-proxy'() {
			if (typeof proxy.reload === 'function') proxy.reload(files);
			else if (typeof proxy.reload === 'string') docker(['kill', '-s', proxy.reload, container('proxy')]);
			else docker(['exec', container('proxy'), ...proxy.reload]);
		},
		'restart-app'() { docker(['restart', '-t', '15', container('app')]); },
		'hang-app'() {
			for (const { part, port } of apps) docker(['exec', '-d', container(part), 'node', '-e', `fetch('http://127.0.0.1:${port}/hold?block=5000')`]);
		},
		// One server after the other, the next one when the last has been ready
		// for the three seconds of the page.
		async 'roll'() {
			for (const { part, port } of apps) {
				await later('docker', ['restart', '-t', '15', container(part)]);
				await later('docker', ['exec', container(part), 'node', '-e', `(async () => {
					while (!(await fetch('http://127.0.0.1:${port}/readyz').catch(() => ({}))).ok) await new Promise((r) => setTimeout(r, 100));
					await new Promise((r) => setTimeout(r, 3000));
				})()`]);
			}
		},
		async 'deploy'() {
			for (const { build } of apps) writeFileSync(build, 'build');
			await actions.roll();
		}
	};

	created.push(['rm', '-f', container('visitor')]);
	const visitor = spawn('docker', ['run', '--rm', '-i', '--name', container('visitor'), '--network', id, '-v', `${root}:/repo:ro`,
		'-v', `${authority}:/authority.pem:ro`, '-e', 'NODE_EXTRA_CA_CERTS=/authority.pem', '-w', '/repo/test/proxies', NODE_IMAGE, 'node', 'visitor.js', name, String(apps.length)],
	{ stdio: ['pipe', 'pipe', 'pipe'] });
	visitor.stdin.on('error', () => { /* it has ended, and its exit code is reported */ });
	let stderr = '';
	visitor.stderr.on('data', (chunk) => { stderr += chunk; });
	const results = [];
	const exited = new Promise((resolve) => visitor.once('close', resolve));
	for await (const line of readline.createInterface({ input: visitor.stdout })) {
		let message;
		try { message = JSON.parse(line); } catch { stderr += line + '\n'; continue; }
		if (message.ask) {
			try {
				await actions[message.ask]();
			} catch (error) {
				const detail = String(error.stderr || error.message).trim();
				results.push({ check: message.ask, ok: false, error: detail });
				console.log(`FAILED ${name}: ${message.ask} - ${detail}`);
			}
			visitor.stdin.write('done\n');
			continue;
		}
		results.push(message);
		console.log(`${message.ok ? 'ok    ' : 'FAILED'} ${name}: ${message.check}${message.ok ? message.note ? ` (${message.note})` : '' : ' - ' + message.error}`);
	}
	const code = await exited;
	if (code !== 0 && results.every((result) => result.ok)) results.push({ check: 'visitor', ok: false, error: `exit ${code}: ${stderr.slice(-1500)}` });
	const failures = results.filter((result) => !result.ok);
	if (failures.length > 0) {
		for (const part of ['proxy', ...apps.map((app) => app.part)]) console.log(`--- ${name} ${part} log\n${logs(container(part))}`);
		if (stderr) console.log(`--- ${name} visitor\n${stderr.slice(-3000)}`);
	}
	return failures;
}

/** The end of a container's output. A proxy writes its errors to stderr, nginx one line per request to stdout. */
function logs(container) {
	const { stdout, stderr } = spawnSync('docker', ['logs', '--tail', '20000', container], { encoding: 'utf8', maxBuffer: 1 << 26 });
	return [stdout, stderr].map((text) => text.split('\n').slice(-40).join('\n')).join('\n');
}

const failures = [];
try {
	buildFixture();
	if (names.some((name) => PROXIES[name].servers)) {
		// SvelteKit gives every build a version of its own, so two builds of the
		// same app differ in the names of their files.
		cpSync(path.join(root, 'test/fixture/build'), path.join(root, 'test/fixture', OLD_BUILD), { recursive: true });
		buildFixture();
	}
	for (const image of new Set([NODE_IMAGE, ...names.map((name) => PROXIES[name].image)])) {
		docker(['pull', '--quiet', image], { stdio: ['ignore', 'ignore', 'inherit'] });
	}
	const certs = certificate();
	// The ones with two servers come on their own: they are under load.
	for (const group of [names.filter((name) => !PROXIES[name].servers), names.filter((name) => PROXIES[name].servers)]) {
		failures.push(...(await Promise.all(group.map((name) => testProxy(name, certs).catch((error) => {
			console.log(`FAILED ${name}: ${error.message}`);
			return [{ check: 'setup' }];
		})))).flat());
	}
} finally {
	cleanUp();
}
console.log(failures.length === 0 ? `\n${names.join(', ')}: every check passed` : `\n${failures.length} check(s) failed`);
process.exit(failures.length === 0 ? 0 : 1);
