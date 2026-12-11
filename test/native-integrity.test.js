import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { verifyNativeIntegrity } from '../src/native-integrity.js';

const temporary = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
const digest = value => createHash('sha256').update(value).digest('hex');
function payload() {
	const root = mkdtempSync(join(tmpdir(), 'native-integrity-')); temporary.push(root);
	const directory = join(root, 'payload'); mkdirSync(directory);
	const values = { 'package.json': '{"name":"uWebSockets.js","version":"20.69.0"}\n', 'uws.js': 'module.exports = { accepted: true };\n', 'native.node': Buffer.from([0, 1, 2, 255]) };
	for (const [name, value] of Object.entries(values)) writeFileSync(join(directory, name), value);
	return { root, directory, values, accepted: { files: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, digest(value)])) } };
}

describe('package-local native integrity', () => {
	it('checks raw files without evaluating the JavaScript entry', () => {
		const fixture = payload();
		const result = verifyNativeIntegrity(fixture.directory, fixture.accepted);
		expect(result).toEqual({ directory: fixture.directory, entry: join(fixture.directory, 'uws.js'), version: '20.69.0' });
	});

	it.each(['uws.js', 'package.json', 'native.node'])('refuses changed %s before loading it', name => {
		const fixture = payload(); writeFileSync(join(fixture.directory, name), 'changed');
		expect(() => verifyNativeIntegrity(fixture.directory, fixture.accepted)).toThrow(/integrity verification/);
	});

	it('refuses absent, extra, nested and missing-file payloads', () => {
		const fixture = payload();
		expect(() => verifyNativeIntegrity(join(fixture.root, 'missing'), fixture.accepted)).toThrow(/integrity verification/);
		writeFileSync(join(fixture.directory, 'extra'), 'extra');
		expect(() => verifyNativeIntegrity(fixture.directory, fixture.accepted)).toThrow(/file set/);
		rmSync(join(fixture.directory, 'extra')); rmSync(join(fixture.directory, 'uws.js'));
		expect(() => verifyNativeIntegrity(fixture.directory, fixture.accepted)).toThrow(/file set/);
		mkdirSync(join(fixture.directory, 'uws.js'));
		expect(() => verifyNativeIntegrity(fixture.directory, fixture.accepted)).toThrow(/regular file/);
	});

	it('allows a linked node_modules ancestor and refuses linked payload entries', context => {
		const fixture = payload();
		const alias = join(fixture.root, 'node_modules');
		try { symlinkSync(fixture.root, alias, 'junction'); } catch (error) { if (['EPERM', 'ENOSYS'].includes(error.code)) return context.skip(); throw error; }
		expect(verifyNativeIntegrity(join(alias, 'payload'), fixture.accepted).version).toBe('20.69.0');
		expect(verifyNativeIntegrity(join(alias, 'payload') + sep, fixture.accepted).version).toBe('20.69.0');
		rmSync(alias);
		const linkedPayload = join(fixture.root, 'linked-payload'); symlinkSync(fixture.directory, linkedPayload, 'junction');
		for (const suffix of ['', sep, sep + '.', sep + sep]) {
			expect(() => verifyNativeIntegrity(linkedPayload + suffix, fixture.accepted)).toThrow(/not a directory/);
		}
		rmSync(linkedPayload);
		const original = join(fixture.root, 'original'); writeFileSync(original, fixture.values['uws.js']); rmSync(join(fixture.directory, 'uws.js'));
		try { symlinkSync(original, join(fixture.directory, 'uws.js'), 'file'); } catch (error) { if (['EPERM', 'ENOSYS'].includes(error.code)) return context.skip(); throw error; }
		expect(() => verifyNativeIntegrity(fixture.directory, fixture.accepted)).toThrow(/regular file/);
	});

	for (const layout of ['regular', 'linked-ancestor', 'linked-payload']) it('verifies the default package layout with ' + layout, async context => {
		const fixture = payload();
		const adapter = join(fixture.root, 'adapter');
		for (const dir of ['src', 'scripts']) mkdirSync(join(adapter, dir), { recursive: true });
		writeFileSync(join(adapter, 'package.json'), '{"type":"module"}');
		writeFileSync(join(adapter, 'scripts/uws-accepted.json'), JSON.stringify(fixture.accepted));
		const helper = join(adapter, 'src/native-integrity.js');
		writeFileSync(helper, readFileSync(fileURLToPath(new URL('../src/native-integrity.js', import.meta.url))));
		const modules = join(adapter, 'node_modules');
		const directory = join(modules, 'uWebSockets.js');
		try {
			if (layout === 'linked-ancestor') {
				const installed = join(fixture.root, 'installed'); mkdirSync(installed);
				symlinkSync(installed, modules, 'junction');
			} else mkdirSync(modules);
			if (layout === 'linked-payload') symlinkSync(fixture.directory, directory, 'junction');
			else {
				mkdirSync(directory);
				for (const [name, value] of Object.entries(fixture.values)) writeFileSync(join(directory, name), value);
			}
		} catch (error) { if (['EPERM', 'ENOSYS'].includes(error.code)) return context.skip(); throw error; }
		const { verifyNativeIntegrity: verify } = await import(pathToFileURL(helper).href);
		if (layout === 'linked-payload') {
			expect(() => verify()).toThrow(/not a directory/);
			for (const suffix of ['', sep, sep + '.', sep + sep]) expect(() => verify(directory + suffix)).toThrow(/not a directory/);
		} else {
			expect(verify().version).toBe('20.69.0');
			for (const suffix of ['', sep, sep + '.', sep + sep]) expect(verify(directory + suffix).version).toBe('20.69.0');
		}
	});

	for (const skip of [false, true]) for (const changed of [false, true]) it('anchors a relocated runtime with client-only bypass=' + skip + ', changed=' + changed, () => {
		const root = mkdtempSync(join(tmpdir(), 'native-runtime-')); temporary.push(root);
		const adapter = join(root, 'node_modules/svelte-adapter-uws');
		const native = join(adapter, 'node_modules/uWebSockets.js');
		const shadow = join(root, 'node_modules/uWebSockets.js');
		for (const dir of [native, shadow, join(adapter, 'src/internal'), join(adapter, 'scripts'), join(root, 'build')]) mkdirSync(dir, { recursive: true });
		const entry = 'module.exports = { accepted: true };\n';
		const pkg = '{"name":"uWebSockets.js","version":"20.69.0","main":"uws.js"}\n';
		writeFileSync(join(native, 'package.json'), pkg); writeFileSync(join(native, 'uws.js'), changed ? 'require("node:fs").writeFileSync(process.env.NATIVE_BAD_MARKER,"loaded");module.exports={};\n' : entry);
		writeFileSync(join(adapter, 'scripts/uws-accepted.json'), JSON.stringify({ files: { 'package.json': digest(pkg), 'uws.js': digest(entry) } }));
		for (const file of ['src/native-integrity.js', 'src/internal/native.js']) writeFileSync(join(adapter, file), readFileSync(fileURLToPath(new URL('../' + file, import.meta.url))));
		writeFileSync(join(adapter, 'package.json'), JSON.stringify({ name: 'svelte-adapter-uws', type: 'module', exports: { './internal/native': './src/internal/native.js' } }));
		writeFileSync(join(shadow, 'package.json'), '{"main":"uws.js"}'); writeFileSync(join(shadow, 'uws.js'), 'require("node:fs").writeFileSync(process.env.NATIVE_SHADOW_MARKER,"loaded");module.exports={};');
		const run = join(root, 'build/index.mjs'); writeFileSync(run, 'try { const native=await import("svelte-adapter-uws/internal/native"); console.log(JSON.stringify(native.default)); } catch (error) { console.log(JSON.stringify({code:error.code}));process.exitCode=1; }');
		const badMarker = join(root, 'bad.marker'), shadowMarker = join(root, 'shadow.marker');
		const result = spawnSync(process.execPath, [run], { cwd: dirname(run), encoding: 'utf8', env: { ...process.env, SVELTE_ADAPTER_UWS_SKIP_NATIVE_CHECK: skip ? '1' : '0', NATIVE_BAD_MARKER: badMarker, NATIVE_SHADOW_MARKER: shadowMarker } });
		expect(result.status).toBe(changed ? 1 : 0);
		expect(JSON.parse(result.stdout)).toEqual(changed ? { code: 'ERR_UWS_INTEGRITY' } : { accepted: true });
		expect(existsSync(badMarker)).toBe(false); expect(existsSync(shadowMarker)).toBe(false);
	});
});

describe('the payload the generated server loads', () => {
	// Every copy carries the same accepted bytes and records which file ran, so a
	// load proves its own location; a changed copy records that it ran at all.
	const entry = 'require("node:fs").writeFileSync(process.env.NATIVE_LOADED_MARKER, __filename);module.exports={accepted:true};\n';
	const changedEntry = 'require("node:fs").writeFileSync(process.env.NATIVE_BAD_MARKER, __filename);module.exports={};\n';
	const manifest = '{"name":"uWebSockets.js","version":"20.69.0","main":"uws.js"}\n';

	/** @param {{ bundle: 'valid' | 'changed' | 'absent', installed: 'valid' | 'changed' | 'absent' }} layout */
	function load(layout) {
		const root = mkdtempSync(join(tmpdir(), 'native-payload-')); temporary.push(root);
		const adapter = join(root, 'node_modules/svelte-adapter-uws');
		for (const dir of [join(adapter, 'src/internal'), join(adapter, 'scripts'), join(root, 'build')]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(adapter, 'scripts/uws-accepted.json'), JSON.stringify({ files: { 'package.json': digest(manifest), 'uws.js': digest(entry) } }));
		for (const file of ['src/native-integrity.js', 'src/internal/native.js']) writeFileSync(join(adapter, file), readFileSync(fileURLToPath(new URL('../' + file, import.meta.url))));
		writeFileSync(join(adapter, 'package.json'), JSON.stringify({ name: 'svelte-adapter-uws', type: 'module', exports: { './internal/native': './src/internal/native.js' } }));
		const copies = { bundle: join(adapter, 'node_modules/uWebSockets.js'), installed: join(root, 'node_modules/uWebSockets.js') };
		for (const [where, state] of Object.entries(layout)) {
			if (state === 'absent') continue;
			mkdirSync(copies[where], { recursive: true });
			writeFileSync(join(copies[where], 'package.json'), manifest);
			writeFileSync(join(copies[where], 'uws.js'), state === 'valid' ? entry : changedEntry);
		}
		const run = join(root, 'build/index.mjs');
		writeFileSync(run, 'try { await import("svelte-adapter-uws/internal/native"); } catch (error) { console.log(JSON.stringify({ code: error.code, payloadSource: error.payloadSource, message: error.message })); process.exitCode = 1; }');
		const loaded = join(root, 'loaded.marker'), bad = join(root, 'bad.marker');
		const result = spawnSync(process.execPath, [run], { cwd: dirname(run), encoding: 'utf8', env: { ...process.env, NATIVE_LOADED_MARKER: loaded, NATIVE_BAD_MARKER: bad } });
		return {
			status: result.status,
			error: result.stdout ? JSON.parse(result.stdout) : null,
			loaded: existsSync(loaded) ? readFileSync(loaded, 'utf8') : null,
			ranChanged: existsSync(bad),
			copies
		};
	}

	it('loads the bundle when it is present and passes, even with another copy installed', () => {
		const run = load({ bundle: 'valid', installed: 'valid' });
		expect(run.status).toBe(0);
		expect(run.loaded).toBe(join(run.copies.bundle, 'uws.js'));
	});

	it('refuses a bundle that fails the check without falling back to an installed copy', () => {
		const run = load({ bundle: 'changed', installed: 'valid' });
		expect(run.status).toBe(1);
		expect(run.error.code).toBe('ERR_UWS_INTEGRITY');
		expect(run.error.payloadSource).toBeUndefined();
		expect(run.error.message).toContain('The bundled uWebSockets.js failed integrity verification: a payload file changed: uws.js');
		expect(run.loaded).toBe(null);
		expect(run.ranChanged).toBe(false);
	});

	it('loads the installed copy when there is no bundle and every file passes the check', () => {
		const run = load({ bundle: 'absent', installed: 'valid' });
		expect(run.status).toBe(0);
		expect(run.loaded).toBe(join(run.copies.installed, 'uws.js'));
	});

	it('refuses an installed copy that fails the check and names its path', () => {
		const run = load({ bundle: 'absent', installed: 'changed' });
		expect(run.status).toBe(1);
		expect(run.error.code).toBe('ERR_UWS_INTEGRITY');
		expect(run.error.payloadSource).toBe('resolved');
		expect(run.error.message).toContain('The uWebSockets.js at ' + run.copies.installed + ' failed integrity verification: a payload file changed: uws.js');
		expect(run.loaded).toBe(null);
		expect(run.ranChanged).toBe(false);
	});

	it('reports a missing payload when there is neither a bundle nor an installed copy', () => {
		const run = load({ bundle: 'absent', installed: 'absent' });
		expect(run.status).toBe(1);
		expect(run.error.code).toBe('ERR_UWS_MISSING');
		expect(run.loaded).toBe(null);
	});

	it('marks a source checkout outside node_modules that has no payload of its own', () => {
		const root = mkdtempSync(join(tmpdir(), 'native-checkout-')); temporary.push(root);
		const checkout = join(root, 'svelte-adapter-uws');
		for (const dir of [join(checkout, 'src/internal'), join(checkout, 'scripts')]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(checkout, 'scripts/uws-accepted.json'), JSON.stringify({ files: { 'package.json': digest(manifest), 'uws.js': digest(entry) } }));
		for (const file of ['src/native-integrity.js', 'src/internal/native.js']) writeFileSync(join(checkout, file), readFileSync(fileURLToPath(new URL('../' + file, import.meta.url))));
		writeFileSync(join(checkout, 'package.json'), JSON.stringify({ name: 'svelte-adapter-uws', type: 'module' }));
		const target = pathToFileURL(join(checkout, 'src/internal/native.js')).href;
		const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'try { await import(' + JSON.stringify(target) + '); } catch (error) { console.log(JSON.stringify({ code: error.code, sourceCheckout: error.sourceCheckout, adapterRoot: error.adapterRoot })); }'], { encoding: 'utf8' });
		const error = JSON.parse(result.stdout);
		expect(error).toEqual({ code: 'ERR_UWS_MISSING', sourceCheckout: true, adapterRoot: realpathSync(checkout) });
	});
});
