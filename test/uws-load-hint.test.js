import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { nativeLoadAction, uwsInstallSpec, uwsLoadErrorMessage, readAdapterPackageJson } from '../src/uws-load-hint.js';

describe('uwsLoadErrorMessage', () => {
	it('recommends the default upstream release from the manifest', () => {
		const pkg = readAdapterPackageJson();
		const spec = pkg.optionalDependencies['uWebSockets.js'];
		const message = uwsLoadErrorMessage(pkg);
		expect(spec).toMatch(/^https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/v\d+\.\d+\.\d+\.tar\.gz$/);
		expect(uwsInstallSpec(pkg)).toBe(spec);
		expect(message).toContain('npm install ' + spec);
		expect(message).toContain('svelte-adapter-uws-preflight');
		expect(message).toContain('svelte-adapter-ws');
	});

	it('locks the same upstream archive that the adapter declares', () => {
		const pkg = readAdapterPackageJson();
		const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
		const spec = pkg.optionalDependencies['uWebSockets.js'];
		const addon = lock.packages['node_modules/uWebSockets.js'];
		expect(lock.packages[''].optionalDependencies['uWebSockets.js']).toBe(spec);
		expect(addon.resolved).toBe(spec);
		expect(addon.integrity).toMatch(/^sha512-/);
	});

	it('requires no install script approval for the adapter', () => {
		const pkg = readAdapterPackageJson();
		for (const hook of ['preinstall', 'install', 'postinstall']) {
			expect(pkg.scripts).not.toHaveProperty(hook);
		}
		for (const [file, entry] of [
			['../package-lock.json', ''],
			['fixture/package-lock.json', '../..'],
			['fixtures/kit3/package-lock.json', 'node_modules/svelte-adapter-uws'],
			['fixtures/svelte4/package-lock.json', 'node_modules/svelte-adapter-uws']
		]) {
			const lock = JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
			expect(lock.packages[entry].hasInstallScript, file).not.toBe(true);
		}
	});

	it('retains the native loader cause and the Linux libc floor', () => {
		const cause = new Error('invalid ELF header');
		const message = uwsLoadErrorMessage(readAdapterPackageJson(), cause);
		expect(message).toContain(cause.message);
		expect(message).toContain('glibc >= 2.38');
	});

	const upstream = 'This version of uWS.js (v20.72.0) supports only Node.js versions 22, 24 and 26 on (glibc) Linux, macOS and Windows.\n\n';
	it.each([
		['an old glibc', upstream + "Error: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by /app/uws_linux_x64_137.node)", 'glibc 2.38 or newer'],
		['musl', upstream + 'Error: Error loading shared library ld-linux-x86-64.so.2: No such file or directory (needed by /app/uws_linux_x64_137.node)', 'no binary for musl'],
		['a Node ABI without a binary', upstream + "Error: Cannot find module './uws_linux_x64_131.node'\nRequire stack:\n- /app/index.js", 'no binary for Node ABI 131 on linux x64'],
		['a CPU without a binary', upstream + "Error: Cannot find module './uws_win32_arm64_137.node'", 'no binary for Node ABI 137 on win32 arm64']
	])('names the change that helps instead of an install for %s', (_name, text, action) => {
		const message = uwsLoadErrorMessage(readAdapterPackageJson(), new Error(text));
		expect(message.split('\n')[1]).toContain(action);
		expect(message).not.toContain('npm install');
		expect(message).toContain('svelte-adapter-uws-preflight');
		expect(message).toContain(text);
	});

	it('shows the install of the default addon when an older one of the application has no binary', () => {
		const pkg = readAdapterPackageJson();
		const message = uwsLoadErrorMessage(pkg, new Error("Cannot find module './uws_linux_x64_137.node'\nRequire stack:\n- /app/index.js"));
		expect(message).toContain('Check your chosen addon version or install the default in your application:\n  npm install ' + pkg.optionalDependencies['uWebSockets.js']);
	});

	it('knows every binary of the default addon', () => {
		const targets = readdirSync(new URL('../node_modules/uWebSockets.js/', import.meta.url)).filter((file) => /^uws_.*\.node$/.test(file));
		expect(targets.length).toBeGreaterThan(0);
		const refused = [];
		for (const platform of ['linux', 'darwin', 'win32']) for (const arch of ['x64', 'arm64']) for (const abi of [115, 127, 131, 137, 141, 147]) {
			const file = `uws_${platform}_${arch}_${abi}.node`;
			if (nativeLoadAction(new Error(`Cannot find module './${file}'`), undefined) === null) expect(targets).toContain(file);
			else refused.push(file);
		}
		expect(targets.filter((file) => refused.includes(file))).toEqual([]);
	});

	it('sends an application on Bun to Node or the adapter for Bun', () => {
		expect(nativeLoadAction(new Error('anything'), '1.5.0')).toMatch(/Run this with Node, or use svelte-adapter-bunserve/);
		expect(nativeLoadAction(new Error('anything'), undefined)).toBeNull();
	});

	it('says where the dependency belongs when the addon is not found', () => {
		const message = uwsLoadErrorMessage(readAdapterPackageJson(), new Error("Cannot find module 'uWebSockets.js'\nRequire stack:\n- /app/build/x.js"));
		expect(message.split('\n')[1]).toContain('package.json of the application');
		expect(message).toContain('npm install https://');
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
		}
	});

	it('strips the github: scheme so the hint is a valid npm install target', () => {
		const githubSpec = (ref) => 'github:uNetworking/uWebSockets.js#' + ref;
		const msg = uwsLoadErrorMessage({
			optionalDependencies: { 'uWebSockets.js': githubSpec('v99.99.99') }
		});
		expect(msg).toContain('npm install ' + githubSpec('v99.99.99').replace(/^github:/, ''));
		expect(msg).not.toContain('github:');
	});
});
