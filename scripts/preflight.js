#!/usr/bin/env node
// Check whether this process can build and boot the native server.
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Under --preserve-symlinks-main the entry URL can name the .bin link.
// Resolve local imports beside the installed script even in that case.
const scriptUrl = pathToFileURL(realpathSync(fileURLToPath(import.meta.url)));
const { isScriptEntry } = await import(new URL('./script-entry.js', scriptUrl));
const { compareVersions, platformVerdict } = await import(new URL('./doctor.js', scriptUrl));
const { nativeLoadAction, readAdapterPackageJson, uwsRecovery } = await import(new URL('../src/uws-load-hint.js', scriptUrl));
const { oldNativeNotice, probeNativeVersion } = await import(new URL('../src/internal/native-require.js', scriptUrl));

export function detectLibc(report = process.report) {
	if (process.platform !== 'linux') return null;
	try {
		const header = report.getReport().header;
		return header.glibcVersionRuntime
			? { name: 'glibc', version: String(header.glibcVersionRuntime) }
			: { name: 'musl', version: null };
	} catch {
		return null;
	}
}

export function evaluatePreflight({
	pkg,
	nodeVersion,
	platform,
	arch,
	libc,
	nativeVersion,
	nativeError,
	nativeCause = nativeError,
	bun = process.versions.bun
}) {
	const results = [];
	const floor = String(pkg.engines?.node || '>=0').match(/\d+(?:\.\d+){0,2}/)?.[0] || '0';
	results.push(bun
		? { name: 'node', status: 'fail', detail: 'Bun ' + bun, fix: nativeLoadAction(null, bun) }
		: compareVersions(nodeVersion, floor) < 0 ? {
			name: 'node', status: 'fail',
			detail: nodeVersion + ' (requires ' + pkg.engines.node + ')',
			fix: 'install a supported Node release before installing or building the app'
		}
		: { name: 'node', status: 'ok', detail: nodeVersion + ' (requires ' + pkg.engines.node + ')' });

	if (platform === 'linux' && libc === null) {
		results.push({
			name: 'platform', status: 'fail', detail: platform + '/' + arch + ' libc unknown',
			fix: 'run on a detectable glibc >= 2.38 environment; musl has no published binary'
		});
	} else {
		results.push(platformVerdict(platform, arch, libc));
	}

	if (nativeError !== null || nativeVersion === null) {
		results.push({
			name: 'uWebSockets.js', status: 'fail',
			detail: 'not loadable' + (nativeError ? ' (' + nativeError + ')' : ''),
			// An install cannot help on a runtime or platform that failed above.
			...(results.every((result) => result.status === 'ok') && { fix: nativeLoadAction(nativeCause, bun) ?? uwsRecovery(pkg) })
		});
	} else {
		const notice = oldNativeNotice(nativeVersion);
		results.push({ name: 'uWebSockets.js', status: notice ? 'warn' : 'ok', detail: notice ?? nativeVersion });
	}
	return results;
}

function probeNative() {
	try {
		return { nativeVersion: probeNativeVersion(), nativeError: null };
	} catch (error) {
		return {
			nativeVersion: null,
			nativeError: String(error instanceof Error ? error.message : error).split('\n')[0],
			nativeCause: error
		};
	}
}

export async function runPreflight({
	pkg = readAdapterPackageJson(),
	nodeVersion = process.version,
	platform = process.platform,
	arch = process.arch,
	libc = detectLibc(),
	native = probeNative(),
	log = console.log,
	error = console.error
} = {}) {
	const results = evaluatePreflight({
		pkg, nodeVersion, platform, arch, libc,
		...native
	});
	log('preflight: ' + pkg.name + '@' + pkg.version + ' | Node ' + nodeVersion +
		' | ABI ' + process.versions.modules + ' | ' + platform + '/' + arch);
	for (const result of results) {
		const line = '  ' + ({ ok: 'OK  ', warn: 'WARN' }[result.status] ?? 'FAIL') + ' ' +
			result.name + '  ' + result.detail;
		(result.status === 'ok' ? log : error)(line);
		if (result.status !== 'ok' && result.fix) error('       fix: ' + result.fix);
	}
	const failed = results.filter((result) => result.status === 'fail');
	if (failed.length) {
		error('preflight FAILED at prerequisite boundary: ' + failed.map((result) => result.name).join(', '));
		return { ok: false, results };
	}
	log('preflight OK - Node, platform/libc, and the native addon are ready.');
	return { ok: true, results };
}

if (isScriptEntry(import.meta.url)) {
	if (process.argv.length === 3 && ['--help', '-h'].includes(process.argv[2])) {
		console.log('Usage: svelte-adapter-uws-preflight\nCheck Node, platform and native addon prerequisites.');
	} else {
		const result = await runPreflight();
		if (!result.ok) process.exitCode = 1;
	}
}
