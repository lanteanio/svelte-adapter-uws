import { execFileSync, spawnSync } from 'node:child_process';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyNativePackage } from '../scripts/check-native-package.js';
import { readAcceptedNativeManifest } from '../src/native-integrity.js';
import { hasUWS } from './helpers/real-runtime.js';
import { runNpm } from './helpers/run-npm.js';
import { nativeIdentity } from '../scripts/install-tuple.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/migration-0.5', import.meta.url));
const currentPackage = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// The wire half needs the native runtime; it skips VISIBLY without it (and
// helpers/real-runtime.js fails the whole file under CI when uWS is absent),
// so a pass can never mean "the real half silently did not run".
const itUWS = hasUWS ? it : it.skip;

function lockFields(source) {
	return Object.fromEntries(source.trim().split(/\r?\n/).map((line) => {
		const at = line.indexOf('=');
		return [line.slice(0, at), line.slice(at + 1)];
	}));
}

function compatibilityRows() {
	const lines = readFileSync(new URL('../docs/compatibility.v2.csv', import.meta.url), 'utf8')
		.trim().split(/\r?\n/);
	const headers = lines.shift().split(',');
	return lines.map((line) => Object.fromEntries(line.split(',').map((value, index) => [headers[index], value])));
}

function packInto(temp) {
	// Keep lifecycle output visible so an accidental prepack report breaks this same JSON parse as CI.
	const packArgs = ['pack', '--json', '--foreground-scripts', '--ignore-scripts=false', '--pack-destination', temp];
	const packed = JSON.parse(runNpm(packArgs, {
		cwd: root,
		encoding: 'utf8',
		timeout: 120000
	}));
	expect(packed).toHaveLength(1);
	const tarball = path.join(temp, packed[0].filename);
	expect(existsSync(tarball)).toBe(true);
	return tarball;
}

function migrateConsumer(consumer) {
	const packagePath = path.join(consumer, 'package.json');
	const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
	manifest.dependencies['svelte-adapter-uws'] = currentPackage.version;
	writeFileSync(packagePath, JSON.stringify(manifest, null, 2) + '\n');

	const hooksPath = path.join(consumer, 'hooks.ws.js');
	const hooks = readFileSync(hooksPath, 'utf8');
	const oldProjection = "\tkey: 'id',\n\tbinary: false,";
	const explicitProjection = "\tkey: 'id',\n\tselect: ({ id, name }) => ({ id, name }),\n\tclientUpdateFields: ['typing'],\n\tbinary: false,";
	if (!hooks.includes(oldProjection)) throw new Error('0.5 projection fixture drifted');
	writeFileSync(hooksPath, hooks.replace(oldProjection, explicitProjection));

	const publishPath = path.join(consumer, 'publish.js');
	const publish = readFileSync(publishPath, 'utf8');
	const oldPublish = "\t\tname: user.name\n\t});";
	const explicitSequence = "\t\tname: user.name\n\t}, { seq: false });";
	if (!publish.includes(oldPublish)) throw new Error('0.5 sequence fixture drifted');
	writeFileSync(publishPath, publish.replace(oldPublish, explicitSequence));
}

// Copy the locked fixture, apply the documented migration edits, and REALLY
// install the packed candidate: extracting the tarball would give the
// package's files without its declared dependency tree, so a runtime module
// importing a production dependency fails at import time and the rehearsal
// proves nothing about what a consumer actually gets. npm resolves the same
// graph a consumer would. Even without lifecycle scripts or separate optional
// installs, the bundled native payload remains available to the packed loader.
function prepareMigratedConsumer(temp, tarball) {
	const consumer = path.join(temp, 'consumer');
	cpSync(fixture, consumer, { recursive: true });
	migrateConsumer(consumer);

	runNpm(['install', tarball,
		'--no-audit', '--no-fund', '--omit=optional', '--ignore-scripts'
	], {
		cwd: consumer,
		encoding: 'utf8',
		timeout: 300000
	});
	const installed = path.join(consumer, 'node_modules', 'svelte-adapter-uws');
	if (!existsSync(path.join(installed, 'package.json'))) throw new Error('tarball did not install');
	return consumer;
}

describe('0.5 to 0.6 executable migration route', () => {
	let packDir;
	let tarball;
	const accepted = readAcceptedNativeManifest();
	const differentExpectedDigest = { ...accepted, files: { ...accepted.files, source_commit: '0'.repeat(64) } };
	beforeAll(() => {
		packDir = mkdtempSync(path.join(tmpdir(), 'adapter-uws-migration-pack-'));
		tarball = packInto(packDir);
		expect(verifyNativePackage(readFileSync(tarball), accepted)).toEqual({ files: Object.keys(accepted.files).length });
	}, 150_000);
	afterAll(() => {
		if (packDir) rmSync(packDir, { recursive: true, force: true });
	});

	it('refuses the publication archive against a conflicting reviewed metadata digest', () => {
		expect(() => verifyNativePackage(readFileSync(tarball), differentExpectedDigest))
			.toThrow(/Bundled native bytes differ: source_commit/);
	});

	it('migrates the locked 0.5.12 consumer to the packed candidate and executes its modules', async () => {
		const baseline = JSON.parse(readFileSync(path.join(fixture, 'package.json'), 'utf8'));
		const lock = lockFields(readFileSync(path.join(fixture, 'baseline.lock'), 'utf8'));
		const rows = compatibilityRows();
		// Bound to the row whose adapter version IS the locked baseline's, not
		// to whichever row currently holds the stable channel: the baseline is
		// a fact about ITS era, and the binding must survive that era leaving
		// the stable slot at the next promotion.
		const era = rows.find((row) => row.adapter_version === lock['adapter.version']);
		const candidate = rows.find((row) => row.current === 'true');

		expect(baseline.dependencies['svelte-adapter-uws']).toBe('0.5.12');
		expect(lock['adapter.version']).toBe(baseline.dependencies['svelte-adapter-uws']);
		expect(lock['adapter.integrity']).toBe('sha512-j/Ss6JbeNQZ1tiuDgqb4s5//CTZ2EHM+LSLKOMu7NbHWcXn1zKgOcAmrJkuvQlUA2OtCB8g9GIigl3N+Y/xViw==');
		// The baseline quotes its era's native install spec WHOLE and verbatim
		// - decomposing it into pieces would hide it from the pin scanner and
		// from anyone grepping for the tag. The scanner detects it and allows
		// exactly its own era's ref, because that ref is an authenticated
		// historical compatibility fact; a baseline naming any other tag fails
		// the pin gate like a stale spec.
		expect(era, 'the compatibility manifest no longer records the baseline era').toBeTruthy();
		expect(lock['uwebsockets']).toBe(era.uwebsockets);
		expect(candidate.adapter_version).toBe(currentPackage.version);
		expect(candidate.uwebsockets).toBe(nativeIdentity(currentPackage));

		const temp = mkdtempSync(path.join(tmpdir(), 'adapter-uws-migration-'));
		try {
			const consumer = prepareMigratedConsumer(temp, tarball);

			const hooks = await import(pathToFileURL(path.join(consumer, 'hooks.ws.js')).href);
			const subscriptions = new Set();
			const ws = {
				getUserData: () => ({
					id: 'operator-1',
					name: 'Alice',
					role: 'admin',
					sessionToken: 'must-not-project'
				}),
				subscribe(topic) { subscriptions.add(topic); return true; },
				unsubscribe(topic) { return subscriptions.delete(topic); },
				isSubscribed(topic) { return subscriptions.has(topic); }
			};
			const sent = [];
			const platform = {
				send(_ws, topic, event, data) { sent.push({ topic, event, data }); return 1; },
				publish(topic, event, data, options) { sent.push({ topic, event, data, options }); return true; }
			};
			hooks.presence.join(ws, 'operators', platform);
			hooks.presence.flushDiffs();
			expect(hooks.presence.list('operators')).toEqual([{ id: 'operator-1', name: 'Alice' }]);
			expect(JSON.stringify(sent)).not.toContain('sessionToken');
			expect(JSON.stringify(sent)).not.toContain('admin');

			const publishing = await import(pathToFileURL(path.join(consumer, 'publish.js')).href);
			// Shape check only - the wire rehearsal below owns the publish
			// proof; this pins that the migrated source carries the documented
			// option.
			publishing.announce(platform, { id: 'operator-1', name: 'Alice' });
			expect(sent.at(-1).options).toEqual({ seq: false });
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	}, 180000);

	// npm ls is the verification step consumers and sibling CI run; a plain
	// install of the exact packed tarball must pass it with no problem at all.
	itUWS('passes npm ls --all and npm ls uWebSockets.js after a plain install of the packed tarball', () => {
		const temp = mkdtempSync(path.join(tmpdir(), 'adapter-uws-npm-ls-'));
		try {
			const consumer = path.join(temp, 'consumer');
			mkdirSync(consumer);
			writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ name: 'npm-ls-consumer', version: '1.0.0', private: true }));
			const npm = (args) => runNpm(args, { cwd: consumer, encoding: 'utf8', timeout: 300000 });
			npm(['install', tarball, '--no-audit', '--no-fund']);
			expect(existsSync(path.join(consumer, 'node_modules', 'svelte-adapter-uws', 'node_modules', 'uWebSockets.js', 'uws.js'))).toBe(true);
			expect(existsSync(path.join(consumer, 'node_modules', 'uWebSockets.js'))).toBe(false);
			// execFileSync throws on a non-zero exit, with npm's report attached.
			npm(['ls', '--all']);
			npm(['ls', 'uWebSockets.js']);
			const listed = JSON.parse(npm(['ls', '--all', '--json']));
			expect(listed.problems ?? []).toEqual([]);
			expect(listed.dependencies['svelte-adapter-uws'].dependencies['uWebSockets.js'].version).toBe(currentPackage.optionalDependencies['uWebSockets.js']);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	}, 300000);

	itUWS('boots the fresh packed consumer and proves the documented edits on the wire', async () => {
		const temp = mkdtempSync(path.join(tmpdir(), 'adapter-uws-migration-wire-'));
		try {
			const consumer = prepareMigratedConsumer(temp, tarball);
			const installed = path.join(consumer, 'node_modules', 'svelte-adapter-uws');
			const bundled = path.join(installed, 'node_modules', 'uWebSockets.js');
			const verifier = await import(pathToFileURL(path.join(installed, 'src', 'native-integrity.js')).href);
			expect(existsSync(path.join(consumer, 'node_modules', 'uWebSockets.js'))).toBe(false);
			expect(verifier.readAcceptedNativeManifest()).toEqual(accepted);
			expect(verifier.verifyNativeIntegrity().directory).toBe(bundled);

			// Load and exercise the real consumer from a child. Windows can only
			// remove the bundled native DLL after the child has exited.
			execFileSync(process.execPath, ['verify-wire.mjs'], {
				cwd: consumer,
				encoding: 'utf8',
				timeout: 30_000
			});

			// Corrupt the first byte of this scratch install's binary. The child
			// must give the bundled verifier's error before the OS can load it.
			const file = `uws_${process.platform}_${process.arch}_${process.versions.modules}.node`;
			const binaryPath = path.join(bundled, file);
			const bytes = readFileSync(binaryPath);
			bytes[0] ^= 0xff;
			writeFileSync(binaryPath, bytes);
			const refused = spawnSync(process.execPath, ['verify-wire.mjs'], {
				cwd: consumer,
				encoding: 'utf8',
				timeout: 30_000
			});
			expect(refused.error).toBeUndefined();
			expect(refused.status).not.toBe(0);
			expect(refused.stderr).toContain('a payload file changed: ' + file);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	}, 180000);
});
