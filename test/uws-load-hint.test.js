import { describe, it, expect } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { uwsInstallSpec, uwsLoadErrorMessage, uwsRecovery, readAdapterPackageJson } from '../src/uws-load-hint.js';
import { pinnedRef, scanText, scanTree } from '../scripts/check-uws-pin.js';
import { nativeIdentity } from '../scripts/install-tuple.js';

const githubSpec = (ref) => 'github:uNetworking/' + 'uWebSockets.js#' + ref;
const archiveSpec = (ref) => 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/' + ref + '.tar.gz';

describe('uwsRecovery', () => {
	const bundled = { optionalDependencies: { 'uWebSockets.js': '20.69.0' }, bundleDependencies: ['uWebSockets.js'] };
	const archive = archiveSpec('v20.69.0');

	it('maps the declared version to the archive it was accepted from, as the tuple scripts do', () => {
		expect(uwsInstallSpec(bundled)).toBe(archive);
		expect(nativeIdentity(bundled)).toBe(archive);
		expect(uwsInstallSpec(readAdapterPackageJson())).toBe(nativeIdentity(readAdapterPackageJson()));
	});

	it('sends a bundle that fails its check back to a reinstall', () => {
		const cause = Object.assign(new Error('The bundled uWebSockets.js failed integrity verification: a payload file changed: uws.js'), { code: 'ERR_UWS_INTEGRITY' });
		expect(uwsRecovery(bundled, cause)).toEqual(['Reinstall svelte-adapter-uws to restore its accepted native bundle (v20.69.0).']);
	});

	it('names the archive and the yarn berry line for an install without the bundle', () => {
		for (const cause of [
			Object.assign(new Error('svelte-adapter-uws has no native bundle, and no uWebSockets.js resolves from it.'), { code: 'ERR_UWS_MISSING' }),
			Object.assign(new Error('The uWebSockets.js at /app/node_modules/uWebSockets.js failed integrity verification: a payload file changed: uws.js'), { code: 'ERR_UWS_INTEGRITY', payloadSource: 'resolved' })
		]) {
			const lines = uwsRecovery(bundled, cause);
			expect(lines.join('\n')).toContain('npm install ' + archive);
			expect(lines.join('\n')).toContain('"resolutions": { "uWebSockets.js": "' + archive + '" }');
			const message = uwsLoadErrorMessage(bundled, cause);
			expect(message).toContain(cause.message);
			expect(message).toContain('svelte-adapter-uws-preflight');
		}
	});

	it('sends a source checkout without its dependencies to npm ci in that checkout', () => {
		const cause = Object.assign(new Error('svelte-adapter-uws has no native bundle, and no uWebSockets.js resolves from it.'), { code: 'ERR_UWS_MISSING', sourceCheckout: true, adapterRoot: '/src/svelte-adapter-uws' });
		expect(uwsRecovery(bundled, cause)).toEqual(['This svelte-adapter-uws is a source checkout without its dependencies. Run npm ci in /src/svelte-adapter-uws.']);
	});

	it('keeps the plain install line for an unbundled historical manifest', () => {
		expect(uwsRecovery({ optionalDependencies: { 'uWebSockets.js': archive } })).toEqual(['npm install ' + archive]);
	});
});

describe('uwsLoadErrorMessage', () => {
	it('keeps the pinned native version in bundle recovery guidance', () => {
		const pkg = JSON.parse(
			readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
		);
		const spec = pkg.optionalDependencies['uWebSockets.js'];
		expect(spec).toBeTruthy();
		const version = pinnedRef(pkg);
		expect(version).toBeTruthy();

		const msg = uwsLoadErrorMessage(pkg);
		// The bundle keeps its source identity without recommending a second
		// unchecked install outside the accepted package-local payload.
		expect(msg).toContain(version);
		expect(msg).toContain('accepted native bundle');
		expect(msg).not.toContain('npm install ' + uwsInstallSpec(pkg));
		// The HTTPS archive path does not require a Git client.
		expect(msg).not.toMatch(/\bgit\b/i);
		// The verification step runs the real payload check under every package manager.
		expect(msg).toContain('svelte-adapter-uws-preflight');
		expect(msg).not.toContain('npm ls');
	});

	it('pins one HTTPS archive in the manifest and lockfile', () => {
		const pkg = readAdapterPackageJson();
		const lock = JSON.parse(
			readFileSync(fileURLToPath(new URL('../package-lock.json', import.meta.url)), 'utf8')
		);
		const pinned = archiveSpec('v20.69.0');
		expect(uwsInstallSpec(pkg)).toBe(pinned);
		expect(pkg.optionalDependencies['uWebSockets.js']).toBe('20.69.0');
		expect(lock.packages[''].optionalDependencies['uWebSockets.js']).toBe('20.69.0');
		expect(nativeIdentity(pkg)).toBe(pinned);
		expect(lock.packages['node_modules/uWebSockets.js'].resolved).toBe(pinned);
		expect(lock.packages['node_modules/uWebSockets.js'].integrity).toMatch(/^sha512-/);
		expect(pkg.scripts.postinstall).toBe('node scripts/check-native-install.js');
		expect(pkg.files).toContain('scripts/check-native-install.js');
	});

	it('retains the native loader cause and the Linux libc floor', () => {
		const cause = new Error('/lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38` not found');
		const message = uwsLoadErrorMessage(readAdapterPackageJson(), cause);
		expect(message).toContain(cause.message);
		expect(message).toContain('glibc >= 2.38');
	});

	it('reads the real optionalDependencies pin from the adapter package.json', () => {
		const pkg = readAdapterPackageJson();
		expect(pkg?.optionalDependencies?.['uWebSockets.js']).toMatch(/^\d+\.\d+\.\d+$/);
		expect(uwsInstallSpec(pkg)).toContain('/uWebSockets.js/archive/refs/tags/v' + pkg?.optionalDependencies?.['uWebSockets.js'] + '.tar.gz');
	});

	it('fails closed instead of recommending moving HEAD when the spec is absent', () => {
		for (const missing of [
			undefined,
			{ optionalDependencies: {} },
			{ optionalDependencies: { 'uWebSockets.js': 'uNetworking/uWebSockets.' + 'js' } },
			{ optionalDependencies: { 'uWebSockets.js': 'github:uNetworking/uWebSockets.' + 'js#' } }
		]) {
			const message = uwsLoadErrorMessage(missing);
			expect(message).not.toContain('npm install uNetworking/' + 'uWebSockets.js');
			expect(message).toContain('package metadata is available');
			expect(message).toContain('exact native-addon command from Version compatibility');
		}
	});

	it('strips the github: scheme so the hint is a valid npm install target', () => {
		const msg = uwsLoadErrorMessage({
			optionalDependencies: { 'uWebSockets.js': githubSpec('v99.99.99') }
		});
		expect(msg).toContain('npm install ' + githubSpec('v99.99.99').replace(/^github:/, ''));
		expect(msg).not.toContain('github:');
	});
});

// The pin guard's own tests. The single source of truth only helps where it is
// actually called; the drift that shipped twice was in text nobody re-derives -
// install blocks, a JSDoc example, a harness constant. A guard that reports the
// tree clean while being unable to see the reference it was written for is
// worse than no guard, so each rule it draws is pinned here.
//
// `spec()` builds the synthetic specs below so the assertions themselves do not
// read as stale install lines to the guard when it scans this file.
const spec = (ref) => `uNetworking/uWebSockets.js#${ref}`;

describe('check-uws-pin', () => {
	it('flags an install line naming a tag other than the pin', () => {
		const text = `Install the addon:\n\nnpm install ${spec('v20.60.0')}\n`;
		const found = scanText(text, 'v20.69.0');
		expect(found).toEqual([{ line: 3, ref: 'v20.60.0', stale: true }]);
	});

	it('canonicalizes the GitHub repository identity case-insensitively', () => {
		const lowercase = `npm install uNetworking/uwebsockets.js#${'v20.60.0'}\n`;
		expect(scanText(lowercase, 'v20.69.0')).toEqual([
			{ line: 1, ref: 'v20.60.0', stale: true }
		]);
	});

	it('canonicalizes npm-valid GitHub URL specs with an optional .git suffix', () => {
		for (const prefix of ['https://github.com/', 'git+https://github.com/']) {
			const text = `npm install ${prefix}uNetworking/uWebSockets.js.git#${'v20.60.0'}\n`;
			expect(scanText(text, 'v20.69.0')).toEqual([
				{ line: 1, ref: 'v20.60.0', stale: true }
			]);
		}
	});

	it('canonicalizes npm-valid GitHub SSH and scp specs with an optional .git suffix', () => {
		for (const nativeUrl of [
			'git+ssh://git@github.com/uNetworking/uWebSockets.' + 'js.git' + '#',
			'ssh://git@github.com/uNetworking/uWebSockets.' + 'js.git' + '#',
			'git@github.com:uNetworking/uWebSockets.' + 'js.git' + '#'
		]) {
			expect(scanText('npm install ' + nativeUrl + 'v20.60.0\n', 'v20.69.0')).toEqual([
				{ line: 1, ref: 'v20.60.0', stale: true }
			]);
		}
	});

	it('canonicalizes npm-normalized owners, queries, and semver selectors', () => {
		for (const nativeUrl of [
			'git+https://github.com/%75Networking/uWebSockets.' + 'js.git' + '#' + 'v20.60.0',
			'git+ssh://git@github.com/%75Networking/uWebSockets.' + 'js.git' + '#' + 'v20.60.0',
			'git+https://github.com/uNetworking/uWebSockets.' + 'js.git?x=1' + '#' + 'v20.60.0',
			'github:uNetworking/uWebSockets.' + 'js#semver:' + 'v20.60.0',
			'git+https://github.com/uNetworking/uWebSockets.' + 'js.git#semver:' + 'v20.60.0'
		]) {
			expect(scanText('npm install ' + nativeUrl + '\n', 'v20.69.0')).toEqual([
				{ line: 1, ref: 'v20.60.0', stale: true }
			]);
		}
	});

	it('accepts a reference that names the pin', () => {
		const text = `npm install ${spec('v20.69.0')}\n`;
		expect(scanText(text, 'v20.69.0').every((r) => r.stale)).toBe(false);
	});

	it('finds stale HTTPS archive install targets', () => {
		const text = 'npm install ' + archiveSpec('v20.60.0') + '\n';
		expect(scanText(text, 'v20.69.0')).toEqual([
			{ line: 1, ref: 'v20.60.0', stale: true }
		]);
	});

	it('leaves a bare version in prose alone', () => {
		// The line CHANGELOG.md and MIGRATION.md legitimately carry about the
		// past. Matching it would force history to be rewritten on every bump.
		const text = 'pinned `uWebSockets.js` to v20.67.0 (was v20.60.0); wins from v20.60 to v20.67\n';
		expect(scanText(text, 'v20.69.0')).toEqual([]);
	});

	it('does not honor a synthetic marker in any path', () => {
		const text = `const stale = '${spec('v20.60.0')}'; // uws-pin-allow: fixture\n`;
		expect(scanText(text, 'v20.69.0')).toEqual([
			{ line: 1, ref: 'v20.60.0', stale: true }
		]);
	});

	it('sees a dependency value and a branch ref, not only tags', () => {
		const text = `"uWebSockets.js": "github:${spec('v20.60.0')}"\n` + `"other": "${spec('master')}"\n`;
		expect(scanText(text, 'v20.69.0').map((r) => r.ref)).toEqual(['v20.60.0', 'master']);
	});

	it('does not read a template hole as a ref', () => {
		// Derived specs are the fix, not the defect: they can never be stale.
		expect(scanText('`uNetworking/uWebSockets.js#${tag}`\n', 'v20.69.0')).toEqual([]);
	});

	it('takes the expected ref from the same derivation the install hints use', () => {
		const pkg = readAdapterPackageJson();
		expect(pinnedRef(pkg)).toBe('v20.69.0');
		expect(uwsLoadErrorMessage(pkg)).toContain(pinnedRef(pkg));
	});

	it('reports no pin when the spec carries no ref', () => {
		expect(pinnedRef(undefined)).toBe(null);
		expect(pinnedRef({ optionalDependencies: { 'uWebSockets.js': 'uNetworking/uWebSockets.' + 'js' } })).toBe(null);
	});
});

describe('check-uws-pin over a tree', () => {
	const repo = fileURLToPath(new URL('..', import.meta.url));
	const install = (ref) => 'npm install svelte-adapter-uws ' + archiveSpec(ref) + '\n';
	const evidence = 'docs/qualification/0.6.0-next.97/';

	// The files the scan reads, copied beside a README of its own, with the
	// native pin at `ref` in the manifest and the current compatibility row.
	const scanCopy = (ref, extra = {}) => {
		const base = mkdtempSync(join(tmpdir(), 'uws-pin-tree-'));
		try {
			const pkg = readAdapterPackageJson();
			const pinned = uwsInstallSpec(pkg);
			pkg.optionalDependencies['uWebSockets.js'] = ref.replace(/^v/, '');
			mkdirSync(join(base, 'docs'));
			cpSync(join(repo, 'docs', 'qualification'), join(base, 'docs', 'qualification'), { recursive: true });
			cpSync(join(repo, 'docs', 'release-manifest.md'), join(base, 'docs', 'release-manifest.md'));
			cpSync(join(repo, 'docs', 'train-records.json'), join(base, 'docs', 'train-records.json'));
			const rows = readFileSync(join(repo, 'docs', 'compatibility.v2.csv'), 'utf8').split(/\r?\n/);
			const current = rows.findIndex((row) => row.split(',')[2] === 'true');
			writeFileSync(join(base, 'docs', 'compatibility.v2.csv'), rows.map((row, index) => (index === current ? row.replace(pinned, archiveSpec(ref)) : row)).join('\n'));
			writeFileSync(join(base, 'package.json'), JSON.stringify(pkg, null, '\t') + '\n');
			const files = { 'README.md': install('v20.69.0'), ...extra };
			for (const [rel, text] of Object.entries(files)) {
				mkdirSync(dirname(join(base, rel)), { recursive: true });
				writeFileSync(join(base, rel), text);
			}
			const listed = ['package.json', 'docs/compatibility.v2.csv', 'docs/release-manifest.md', 'docs/train-records.json', ...Object.keys(files),
				...readdirSync(join(base, 'docs', 'qualification'), { recursive: true }).map((rel) => 'docs/qualification/' + String(rel).split(sep).join('/')).filter((rel) => rel.endsWith('.json'))];
			const result = scanTree(base, () => [...new Set(listed)]);
			return { pinned: result.pinned, listed, stale: result.stale.map((entry) => entry.rel + ':' + entry.ref).sort() };
		} finally {
			if (dirname(base) !== tmpdir()) throw new Error('Unexpected fixture directory');
			rmSync(base, { recursive: true, force: true });
		}
	};

	it('accepts the committed install evidence at the pin, which takes the folders the tuple check reads', () => {
		const { pinned, listed, stale } = scanCopy('v20.69.0');
		expect(pinned).toBe('v20.69.0');
		// The published records' reports quote the commit npm resolved, not the tag.
		expect(listed).toContain('docs/qualification/0.5.12/linux-x64-kit2.70.2.json');
		expect(listed).toContain(evidence + 'tuple.json');
		expect(stale).toEqual([]);
	});

	it('keeps a qualified release\'s tuple and reports out of a pin move, and nothing beside them', () => {
		const moved = 'v20.' + '70.0';
		const { pinned, stale } = scanCopy(moved, { [evidence + 'notes.md']: install('v20.69.0') });
		expect(pinned).toBe(moved);
		// The live install line and a file that is no evidence still name the old tag.
		expect(stale).toEqual(['README.md:v20.69.0', evidence + 'notes.md:v20.69.0']);
	});

	it('refuses stale refs in an unlisted qualification folder or an unexpected tuple field', () => {
		const staleRef = 'v20.' + '60.0';
		const tuplePath = evidence + 'tuple.json';
		const qualified = JSON.parse(readFileSync(join(repo, tuplePath), 'utf8'));
		for (const [path, tuple] of [
			['docs/qualification/9.9.9/tuple.json', { ...qualified, adapter: '9.9.9', native: archiveSpec(staleRef) }],
			[tuplePath, { ...qualified, extra: install(staleRef) }]
		]) {
			const { stale } = scanCopy('v20.69.0', { [path]: JSON.stringify(tuple) });
			expect(stale).toContain(path + ':' + staleRef);
		}
	});
	it('only exempts the ref of the parsed native field in a qualified tuple', () => {
		const path = evidence + 'tuple.json';
		const qualified = readFileSync(join(repo, path), 'utf8');
		const old = 'v20.' + '60.0';
		const duplicate = qualified.replace('{', '{"native":' + JSON.stringify(archiveSpec(old)) + ',');
		const { stale } = scanCopy('v20.69.0', { [path]: duplicate });
		expect(stale).toEqual([path + ':' + old]);
	});

	it('refuses unrelated native refs in both kinds of qualification report', () => {
		const old = 'v20.' + '60.0';
		for (const path of [evidence + 'linux-x64-kit2.70.2.json', 'docs/qualification/0.5.12/linux-x64-kit2.70.2.json']) {
			const report = JSON.parse(readFileSync(join(repo, path), 'utf8'));
			report.note = install(old);
			const { stale } = scanCopy('v20.69.0', { [path]: JSON.stringify(report) });
			expect(stale).toEqual([path + ':' + old]);
		}
	});

	it('binds a resolved commit to its unique nativeResolved field', () => {
		const path = 'docs/qualification/0.5.12/linux-x64-kit2.70.2.json';
		const report = JSON.parse(readFileSync(join(repo, path), 'utf8'));
		const quoted = JSON.stringify(report.nativeResolved);
		const ref = report.nativeResolved.split('#')[1];
		const encoded = quoted.replace('uWebSockets', 'uWebSock\\u0065ts');
		const elsewhere = JSON.stringify({ ...report, note: report.nativeResolved }, null, '\t')
			.replace('"nativeResolved": ' + quoted, '"nativeResolved": ' + encoded);
		const duplicateKey = JSON.stringify(report, null, '\t').replace('{', '{"nativeResolv\\u0065d":null,');
		for (const text of [elsewhere, duplicateKey]) {
			expect(scanCopy('v20.69.0', { [path]: text }).stale).toEqual([path + ':' + ref]);
		}
	});

});
