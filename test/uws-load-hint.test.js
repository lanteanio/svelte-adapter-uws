import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { uwsInstallSpec, uwsLoadErrorMessage, readAdapterPackageJson } from '../src/uws-load-hint.js';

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
		const cause = new Error('/lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38` not found');
		const message = uwsLoadErrorMessage(readAdapterPackageJson(), cause);
		expect(message).toContain(cause.message);
		expect(message).toContain('glibc >= 2.38');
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
