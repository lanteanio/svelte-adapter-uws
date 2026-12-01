// Real disk indexing and actual HTTP delivery: names are created at runtime so
// a checkout filesystem cannot silently normalize the regression fixtures.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect } from 'node:net';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;
const composed = '\u00fcber';
const decomposed = 'u\u0308ber';

function request(port, target, method = 'GET', host = '127.0.0.1') {
	return new Promise((resolve, reject) => {
		const chunks = [];
		const socket = connect(port, '127.0.0.1', () => {
			socket.write(method + ' ' + target + ' HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n');
		});
		socket.setTimeout(10000, () => { socket.destroy(); reject(new Error('HTTP response timed out')); });
		socket.on('data', (chunk) => chunks.push(chunk));
		socket.on('error', reject);
		socket.on('close', () => {
			const data = Buffer.concat(chunks);
			const split = data.indexOf('\r\n\r\n');
			const lines = data.subarray(0, split).toString('latin1').split('\r\n');
			const headers = {};
			for (const line of lines.slice(1)) {
				const colon = line.indexOf(':');
				headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
			}
			resolve({ status: Number(lines[0].split(' ')[1]), headers, body: data.subarray(split + 4).toString() });
		});
	});
}

describeUWS('encoded static and prerendered names on the built runtime', () => {
	let server;
	let tmp;
	let assets;
	let state;
	let prerendered;
	let sequence = 0;
	function index(prefix, files) {
		const dir = path.join(tmp, String(sequence++));
		fs.mkdirSync(dir);
		for (const [name, body] of Object.entries(files)) {
			const file = path.join(dir, name);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, body);
		}
		assets.cacheDir(dir, prefix, false);
	}
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
		assets = await import('./fixture/build/handler/static-assets.js');
		state = await import('./fixture/build/handler/state.js');
		({ prerendered } = await import('./fixture/build/manifest-bridge.js'));
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-clean-names-'));
	}, 400000);
	afterAll(async () => {
		await server?.stop();
		if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('serves a standalone compressed archive with an attachment name', async () => {
		index('/archives', { 'release.tar.gz': 'archive bytes', 'notes.br': 'standalone bytes' });
		for (const [file, body] of [['release.tar.gz', 'archive bytes'], ['notes.br', 'standalone bytes']]) {
			const response = await request(server.port, '/archives/' + file);
			expect(response.status).toBe(200);
			expect(response.headers['content-disposition']).toContain(file);
			expect(response.headers['content-encoding']).toBeUndefined();
			expect(response.body).toBe(body);
		}
	});

	it('decodes an ordinary file name once before choosing a literal percent spelling', async () => {
		index('/quoted-assets', { 'price+tax.txt': 'plus', 'price%2Btax.txt': 'percent' });
		for (const [target, body] of [['price%2Btax.txt', 'plus'], ['price%252Btax.txt', 'percent']]) {
			const response = await request(server.port, '/quoted-assets/' + target);
			expect(response.status).toBe(200);
			expect(response.body).toBe(body);
		}
	});

	it('serves literal bare-percent static and prerendered paths while refusing missing bad escapes', async () => {
		const pngBody = 'bare-percent-png-bytes';
		index('/bare-percent-assets', { '50%off.png': pngBody });
		for (const method of ['GET', 'HEAD']) {
			for (const target of ['/bare-percent-assets/50%off.png', '/bare-percent-assets/50%25off.png']) {
				const response = await request(server.port, target, method);
				expect(response.status, method + ' ' + target).toBe(200);
				expect(response.body, method + ' ' + target).toBe(method === 'HEAD' ? '' : pngBody);
				expect(response.headers['content-length'], method + ' ' + target).toBe(String(Buffer.byteLength(pngBody)));
			}
		}
		expect((await request(server.port, '/bare-percent-assets/missing%zz.png')).status).toBe(400);

		index('/bare-percent-pages', { '50%off.html': 'bare-percent-file-page', '50%off-dir/index.html': 'bare-percent-dir-page' });
		prerendered.add('/bare-percent-pages/50%off');
		prerendered.add('/bare-percent-pages/50%off-dir');
		for (const target of ['/bare-percent-pages/50%off', '/bare-percent-pages/50%25off']) {
			const response = await request(server.port, target);
			expect(response.status, target).toBe(200);
			expect(response.body, target).toBe('bare-percent-file-page');
		}
		const fileSlash = await request(server.port, '/bare-percent-pages/50%off/');
		expect(fileSlash.status).toBe(308);
		expect(fileSlash.headers.location).toBe('/bare-percent-pages/50%25off');

		for (const target of ['/bare-percent-pages/50%off-dir/', '/bare-percent-pages/50%25off-dir/']) {
			const response = await request(server.port, target);
			expect(response.status, target).toBe(200);
			expect(response.body, target).toBe('bare-percent-dir-page');
		}
		const dirBare = await request(server.port, '/bare-percent-pages/50%off-dir');
		expect(dirBare.status).toBe(308);
		expect(dirBare.headers.location).toBe('/bare-percent-pages/50%25off-dir/');
		expect((await request(server.port, '/bare-percent-pages/missing%zz')).status).toBe(400);
	});

	it('preserves a literal file when a prerendered clean path has the same spelling', async () => {
		for (const directory of [false, true]) {
			for (const pageFirst of [true, false]) {
				const prefix = '/literal-clean-' + Number(directory) + Number(pageFirst);
				const file = { about: 'client file' };
				const page = { [directory ? 'about/index.html' : 'about.html']: 'prerendered page' };
				for (const files of pageFirst ? [page, file] : [file, page]) index(prefix, files);
				prerendered.add(prefix + '/about');
				const response = await request(server.port, prefix + '/about');
				expect(response.status).toBe(200);
				expect(response.body).toBe('client file');
				expect(state.prerenderedDirStyle.has(prefix + '/about')).toBe(false);
			}
		}
	});

	it('decodes reserved characters inside a prerendered segment exactly once', async () => {
		index('/quoted-prices', { 'price+tax.html': 'plus', 'price%2Btax.html': 'percent' });
		for (const [encoded, stored, body] of [
			['price%2Btax', 'price+tax', 'plus'], ['price%252Btax', 'price%2Btax', 'percent']
		]) {
			prerendered.add('/quoted-prices/' + stored);
			const response = await request(server.port, '/quoted-prices/' + encoded);
			expect(response.status).toBe(200);
			expect(response.body).toBe(body);
			const alternate = await request(server.port, '/quoted-prices/' + encoded + '/');
			expect(alternate.status).toBe(308);
			expect(alternate.headers.location).toBe('/quoted-prices/' + encodeURI(stored));
		}
	});

	it('keeps an encoded slash in one prerendered path segment', async () => {
		index('/prerender-segments', { 'a/b.html': 'nested prerender' });
		prerendered.add('/prerender-segments/a/b');
		expect((await request(server.port, '/prerender-segments/a/b')).body).toBe('nested prerender');
		for (const separator of ['%2F', '%2f']) {
			const response = await request(server.port, '/prerender-segments/a' + separator + 'b');
			expect([400, 404]).toContain(response.status);
			expect(response.body).not.toContain('nested prerender');
		}
	});

	it('leaves host canonicalization off by default', async () => {
		const response = await request(server.port, '/test.txt', 'GET', 'www.example.com');
		expect(response.status).toBe(200);
		expect(response.headers.location).toBeUndefined();
		expect(response.body.length).toBeGreaterThan(0);
	});

	for (const method of ['GET', 'HEAD']) {
		it('serves browser-encoded spaces and unreserved characters over ' + method, async () => {
			const body = 'space-paren-hyphen-body';
			index('/browser-names-' + method, { 'vtt_wct (34).png': body, 'a-b(c).txt': body, 'nested/file name.txt': body });
			for (const name of ['vtt_wct%20(34).png', 'vtt_wct%20%2834%29.png', 'a%2Db%28c%29.txt', 'a%2db(c).txt', 'nested/file%20name.txt']) {
				const target = '/browser-names-' + method + '/' + name + '?keep=%2F';
				const response = await request(server.port, target, method);
				expect(response.status, target).toBe(200);
				expect(response.body, target).toBe(method === 'HEAD' ? '' : body);
				expect(response.headers['content-length'], target).toBe(String(Buffer.byteLength(body)));
			}
		});
	}

	it('decodes an indexed name only once without traversing directories or matching encoded separators', async () => {
		index('/browser-guards', { 'file name.txt': 'indexed-space-body', 'nested/secret.txt': 'indexed-nested-body' });
		for (const target of [
			'/browser-guards/file%2520name.txt',
			'/browser-guards/nested%2Fsecret.txt',
			'/browser-guards/nested%2fsecret.txt',
			'/browser-guards/nested/../file%20name.txt',
			'/browser-guards/nested/%2e%2e/file%20name.txt',
			'/browser-guards/absent%20name.txt'
		]) {
			const response = await request(server.port, target);
			expect([400, 404], target).toContain(response.status);
			expect(response.body, target).not.toContain('indexed-space-body');
			expect(response.body, target).not.toContain('indexed-nested-body');
		}
		for (const target of ['/browser-guards/file%name.txt', '/browser-guards/file%FFname.txt']) {
			expect((await request(server.port, target)).status, target).toBe(400);
		}
	});

	it.runIf(process.platform === 'win32')('serves indexed Unicode tilde names while refusing filesystem aliases', async () => {
		const name = '\u00dcbersicht~v2.pdf';
		const barePercentBody = 'bare-percent-tilde-body';
		index('/windows-index', {
			[name]: 'unicode-tilde-body',
			'ascii~v2.txt': 'ascii-tilde-body',
			'50%off~v2.txt': barePercentBody,
			['folder/' + name]: 'nested-body'
		});
		const canonical = '/windows-index/' + encodeURIComponent(name);
		for (const target of [canonical, canonical.replace('~', '%7E'), '/windows-index/ascii~v2.txt', '/windows-index/ascii%7Ev2.txt']) {
			const response = await request(server.port, target);
			expect(response.status, target).toBe(200);
			expect(response.body, target).toBe(target.includes('ascii') ? 'ascii-tilde-body' : 'unicode-tilde-body');
		}
		for (const method of ['GET', 'HEAD']) {
			for (const target of ['/windows-index/50%off~v2.txt', '/windows-index/50%25off~v2.txt']) {
				const response = await request(server.port, target, method);
				expect(response.status, method + ' ' + target).toBe(200);
				expect(response.body, method + ' ' + target).toBe(method === 'HEAD' ? '' : barePercentBody);
				expect(response.headers['content-length'], method + ' ' + target).toBe(String(Buffer.byteLength(barePercentBody)));
			}
		}
		const head = await request(server.port, canonical, 'HEAD');
		expect(head.status).toBe(200);
		expect(head.body).toBe('');
		expect(head.headers['content-length']).toBe(String(Buffer.byteLength('unicode-tilde-body')));
		for (const target of [
			'/windows-index/' + name,
			'/windows-index/LONGFI~1.PDF',
			'/windows-index/LONGFI%7E1.PDF',
			'/windows-index/50%off~v2.txt:private',
			'/windows-index/missing%zz~v2.txt',
			canonical + ':private',
			canonical + '%3Aprivate',
			'/windows-index/folder%2F' + encodeURIComponent(name)
		]) expect((await request(server.port, target)).status, target).toBe(400);
		expect((await request(server.port, canonical, 'POST')).status).toBe(400);
		expect((await request(server.port, '/windows-index/50%off~v2.txt', 'POST')).status).toBe(400);
	});

	for (const directory of [false, true]) {
		it('serves the composed clean ' + (directory ? 'directory' : 'file') + ' path with its canonical slash policy', async () => {
			const prefix = directory ? '/clean-directory' : '/clean-file';
			const body = directory ? 'decomposed-directory-body' : 'decomposed-file-body';
			index(prefix, { [decomposed + (directory ? '/index.html' : '.html')]: body });
			const bare = prefix + '/' + composed;
			prerendered.add(bare);
			const canonical = encodeURI(bare + (directory ? '/' : ''));
			const response = await request(server.port, canonical);
			expect(response.status).toBe(200);
			expect(response.body).toBe(body);
			const head = await request(server.port, canonical, 'HEAD');
			expect(head.status).toBe(200);
			expect(head.body).toBe('');
			expect(head.headers['content-length']).toBe(String(Buffer.byteLength(body)));
			const alternate = encodeURI(bare + (directory ? '' : '/')) + '?keep=%2F';
			const redirect = await request(server.port, alternate);
			expect(redirect.status).toBe(308);
			expect(redirect.headers.location).toBe(canonical + '?keep=%2F');
			expect(state.staticCache.get(prefix + '/' + decomposed + (directory ? '/' : '')).buffer.toString()).toBe(body);
			expect(state.prerenderedDirStyle.has(bare)).toBe(directory);
		});
	}

	it('composes the clean path and slash marker of a nonempty base root', async () => {
		const rawBase = '/base-' + decomposed;
		const base = '/base-' + composed;
		index(rawBase, { 'index.html': 'base-root-body' });
		prerendered.add(base);
		const redirect = await request(server.port, encodeURI(base));
		expect(redirect.status).toBe(308);
		expect(redirect.headers.location).toBe(encodeURI(base + '/'));
		const response = await request(server.port, encodeURI(base + '/'));
		expect(response.status).toBe(200);
		expect(response.body).toBe('base-root-body');
		expect(state.staticCache.get(rawBase + '/').buffer.toString()).toBe('base-root-body');
	});

	for (const rawDirectory of [false, true]) {
		for (const aliasDirectory of [false, true]) {
			for (const aliasFirst of [false, true]) {
				it('keeps the real clean name over an NFC alias: raw directory=' + rawDirectory + ', alias directory=' + aliasDirectory + ', alias first=' + aliasFirst, async () => {
					const prefix = '/clean-collision-' + Number(rawDirectory) + Number(aliasDirectory) + Number(aliasFirst);
					const real = { [composed + (rawDirectory ? '/index.html' : '.html')]: 'real-composed-body' };
					const alias = { [decomposed + (aliasDirectory ? '/index.html' : '.html')]: 'alias-decomposed-body' };
					for (const files of aliasFirst ? [alias, real] : [real, alias]) index(prefix, files);
					const bare = prefix + '/' + composed;
					prerendered.add(bare);
					const canonical = encodeURI(bare + (rawDirectory ? '/' : ''));
					const response = await request(server.port, canonical);
					expect(response.status).toBe(200);
					expect(response.body).toBe('real-composed-body');
					const alternate = await request(server.port, encodeURI(bare + (rawDirectory ? '' : '/')));
					expect(alternate.status).toBe(308);
					expect(alternate.headers.location).toBe(canonical);
					expect(state.prerenderedDirStyle.has(bare)).toBe(rawDirectory);
					expect(state.staticCache.get(prefix + '/' + decomposed + (aliasDirectory ? '/' : '')).buffer.toString()).toBe('alias-decomposed-body');
				});
			}
		}
	}

	for (const aliasDirectory of [false, true]) {
		for (const aliasFirst of [false, true]) {
			it('keeps a literal extensionless file over a clean alias: alias directory=' + aliasDirectory + ', alias first=' + aliasFirst, async () => {
				const prefix = '/literal-collision-' + Number(aliasDirectory) + Number(aliasFirst);
				const literal = { [composed]: 'literal-file-body' };
				const alias = { [decomposed + (aliasDirectory ? '/index.html' : '.html')]: 'prerendered-alias-body' };
				for (const files of aliasFirst ? [alias, literal] : [literal, alias]) index(prefix, files);
				const bare = prefix + '/' + composed;
				prerendered.add(bare);
				const response = await request(server.port, encodeURI(bare));
				expect(response.status).toBe(200);
				expect(response.body).toBe('literal-file-body');
				expect(state.prerenderedDirStyle.has(bare)).toBe(false);
				const alternate = await request(server.port, encodeURI(bare + '/'));
				expect(alternate.status).toBe(308);
				expect(alternate.headers.location).toBe(encodeURI(bare));
			});
		}
	}

	it('adds neither a clean alias nor a slash marker when NFC becomes plain ASCII', async () => {
		index('/clean-kelvin-file', { '\u212aey.html': 'kelvin-file' });
		index('/clean-kelvin-dir', { '\u212aey/index.html': 'kelvin-directory' });
		for (const prefix of ['/clean-kelvin-file', '/clean-kelvin-dir']) {
			expect(state.staticCache.has(prefix + '/Key')).toBe(false);
			expect(state.staticCache.has(prefix + '/Key/')).toBe(false);
			expect(state.prerenderedDirStyle.has(prefix + '/Key')).toBe(false);
		}
		expect((await request(server.port, '/clean-kelvin-file/%E2%84%AAey')).body).toBe('kelvin-file');
		expect((await request(server.port, '/clean-kelvin-dir/%E2%84%AAey/')).body).toBe('kelvin-directory');
	});
});
