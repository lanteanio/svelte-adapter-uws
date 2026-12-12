import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { EVAL_TIME_ENV, hasUWS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

it.runIf(hasUWS)('routes the built server startup and shutdown through the public sink exactly once', () => {
	expect(buildFixtureOnce()).toBe(true);
	const env = { ...process.env };
	for (const key of EVAL_TIME_ENV) delete env[key];
	Object.assign(env, { HOST: '127.0.0.1', PORT: '0', SHUTDOWN_DELAY_MS: '1', SHUTDOWN_TIMEOUT: '0' });
	// Install before module evaluation to include the banner. Emit in-process
	// so Windows exercises the same graceful shutdown handler as other hosts.
	const result = spawnSync(process.execPath, ['--input-type=module', '-e', [
		"import { writeSync } from 'node:fs';",
		"import { setOperationalEventSink } from 'svelte-adapter-uws/observability';",
		"setOperationalEventSink(record => { writeSync(1, JSON.stringify(record) + '\\n'); });",
		"await import('./build/index.js');",
		"process.emit('SIGTERM');"
	].join('\n')], {
		cwd: new URL('./fixture/', import.meta.url), env, encoding: 'utf8',
		timeout: 30000, killSignal: 'SIGKILL'
	});
	expect(result.status, result.error?.message || result.stderr).toBe(0);
	// A stray free-text lifecycle line would fail this parse.
	const records = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
		.filter(record => record.component === 'runtime.lifecycle');
	const events = records.map(record => record.event);
	for (const event of [
		'runtime.version', 'runtime.kit.initialized', 'runtime.static.indexed',
		'runtime.websocket.auth-registered', 'runtime.websocket.registered',
		'runtime.listen.bound', 'runtime.warmup.done', 'runtime.ready',
		'runtime.shutdown.started', 'runtime.draining', 'runtime.shutdown.waiting',
		'runtime.shutdown.unbounded', 'runtime.shutdown.complete'
	]) {
		expect(events.filter(name => name === event), event).toHaveLength(1);
	}
	for (const record of records) {
		expect(record).toMatchObject({ severity: 'info', level: 'info', source: 'svelte-adapter-uws' });
	}
	const bound = records[events.indexOf('runtime.listen.bound')];
	expect(bound.message).not.toContain(env.HOST);
	expect(bound.attributes).toMatchObject({ host: env.HOST, scheme: 'http', durationMs: expect.any(Number) });
	expect(bound.attributes.port).toBeGreaterThan(0);
	expect(events.indexOf('runtime.warmup.done')).toBeLessThan(events.indexOf('runtime.ready'));
	expect(records[events.indexOf('runtime.shutdown.started')].attributes.signal).toBe('SIGTERM');
	expect(events.at(-1)).toBe('runtime.shutdown.complete');
}, 400000);
