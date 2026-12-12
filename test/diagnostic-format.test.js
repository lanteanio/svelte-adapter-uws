import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	DIAGNOSTIC_PREFIX,
	emitOperationalEvent,
	formatDiagnostic,
	parseDiagnostic,
	setOperationalEventSink
} from '../src/observability.js';
import { readFileSync } from 'node:fs';
import { emitLifecycleEvent, legacyDiagnosticPrefixes } from '../src/runtime/diagnostic.js';

afterEach(() => {
	setOperationalEventSink(null);
	vi.restoreAllMocks();
});

describe('lifecycle event routing', () => {
	it('uses the original console line only while no sink is installed', () => {
		const writeLine = vi.fn();
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const records = [];
		const emit = () => emitLifecycleEvent('runtime.ready', 'Ready for traffic.', { durationMs: 42 }, writeLine);
		emit();
		const dispose = setOperationalEventSink(record => { records.push(record); });
		emit();
		expect(writeLine).toHaveBeenCalledTimes(1);
		expect(records).toEqual([expect.objectContaining({
			source: 'svelte-adapter-uws', component: 'runtime.lifecycle', event: 'runtime.ready',
			severity: 'info', level: 'info', message: 'Ready for traffic.', attributes: { durationMs: 42 }
		})]);
		expect(info).not.toHaveBeenCalled();
		dispose();
		emit();
		expect(writeLine).toHaveBeenCalledTimes(2);
		expect(records).toHaveLength(1);
	});

	it('bounds configuration text and gives the sink its own copy of the SNI names', () => {
		const hosts = Array(25).fill('a'.repeat(300));
		const sink = vi.fn();
		setOperationalEventSink(sink);
		emitLifecycleEvent('tls.reload.served', 'Renewed certificate now served.',
			{ hosts, hostCount: hosts.length, directory: 'x'.repeat(1000) }, vi.fn());
		const { attributes } = sink.mock.calls[0][0];
		expect(attributes.directory).toHaveLength(512);
		expect(attributes.hostCount).toBe(25);
		expect(attributes.hosts).toEqual(Array(16).fill('a'.repeat(255)));
		attributes.hosts.pop();
		expect(hosts).toHaveLength(25);
	});

	it('falls back once through the canonical pipeline if the sink fails', () => {
		const writeLine = vi.fn();
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		setOperationalEventSink(() => { throw new Error('collector unavailable'); });
		emitLifecycleEvent('runtime.ready', 'Ready for traffic.', { durationMs: 42 }, writeLine);
		expect(writeLine).not.toHaveBeenCalled();
		expect(info).toHaveBeenCalledTimes(1);
		expect(parseDiagnostic(info.mock.calls[0][0]).record.event).toBe('runtime.ready');
		expect(error).toHaveBeenCalledTimes(1);
		expect(parseDiagnostic(error.mock.calls[0][0]).record.event).toBe('operational.sink.failed');
	});
});

describe('cross-package diagnostic contract', () => {
	it('routes structured operational records to an installed process sink', () => {
		const records = [];
		setOperationalEventSink((record) => records.push(record));
		const emitted = emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.listener',
			event: 'runtime.listen.failed',
			severity: 'fatal',
			message: 'listener failed'
		});
		expect(records).toEqual([emitted]);
		expect(emitted.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	it('uses canonical console JSON by default and fails over when a sink throws', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		setOperationalEventSink(() => { throw new Error('collector down'); });
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.listener',
			event: 'runtime.listen.failed',
			severity: 'error',
			message: 'listener failed'
		});
		expect(error).toHaveBeenCalledTimes(2);
		expect(parseDiagnostic(error.mock.calls[0][0])?.record.event).toBe('runtime.listen.failed');
		expect(parseDiagnostic(error.mock.calls[1][0])?.record.event).toBe('operational.sink.failed');
	});

	it('fails over to canonical console output when a sink rejects', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		setOperationalEventSink(async () => { throw new Error('collector rejected'); });
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.listener',
			event: 'runtime.listen.failed',
			severity: 'error',
			message: 'listener failed'
		});
		await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
		expect(parseDiagnostic(error.mock.calls[0][0])?.record.event).toBe('runtime.listen.failed');
		expect(parseDiagnostic(error.mock.calls[1][0])?.record.event).toBe('operational.sink.failed');
	});

	it('never resurrects a sink disposed out of order', () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => {});
		const seen = [];
		const disposeA = setOperationalEventSink((record) => seen.push('a:' + record.event));
		const disposeB = setOperationalEventSink((record) => seen.push('b:' + record.event));

		disposeA();
		disposeA();
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.listener',
			event: 'runtime.listen.started',
			severity: 'info',
			message: 'listener started'
		});
		disposeB();
		disposeB();
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.listener',
			event: 'runtime.listen.restored',
			severity: 'info',
			message: 'listener restored'
		});

		expect(seen).toEqual(['b:runtime.listen.started']);
		expect(info).toHaveBeenCalledTimes(1);
		expect(parseDiagnostic(info.mock.calls[0][0])?.record.event).toBe('runtime.listen.restored');
	});

	it('formats stable source, component, event, and severity fields', () => {
		const line = formatDiagnostic({
			source: 'svelte-adapter-uws',
			component: 'runtime.listener',
			event: 'runtime.listen.failed',
			severity: 'fatal',
			message: 'listener failed',
			occurredAt: '2026-08-02T12:00:00.000Z',
			attributes: { port: 3000 }
		});
		expect(line).toMatch(/^\[lantean\/diagnostic source=svelte-adapter-uws component=runtime\.listener event=runtime\.listen\.failed severity=fatal\]/);
		expect(DIAGNOSTIC_PREFIX).toBe('lantean/diagnostic');
		expect(parseDiagnostic(line)).toMatchObject({
			format: 'canonical',
			record: { source: 'svelte-adapter-uws', component: 'runtime.listener', event: 'runtime.listen.failed', severity: 'fatal' }
		});
	});

	it.each([
		['[adapter-uws] startup warning', 'svelte-adapter-uws', 'runtime.adapter'],
		['[adapter-uws/assert] {"category":"ws.shape"}', 'svelte-adapter-uws', 'runtime.assertion'],
		['[adapter-uws/fatal] {"category":"ws.shape"}', 'svelte-adapter-uws', 'runtime.assertion'],
		['[adapter-uws/devAssert] shape mismatch', 'svelte-adapter-uws', 'runtime.assertion'],
		['[svelte-adapter-uws] authenticate failed', 'svelte-adapter-uws', 'runtime.adapter'],
		['[adapter-uws/testing] upgrade failed', 'svelte-adapter-uws', 'runtime.testing'],
		['[adapter-uws/relay-gap] lost frames', 'svelte-adapter-uws', 'runtime.relay-gap'],
		['[ws] protection posture normal -> elevated', 'svelte-adapter-uws', 'runtime.websocket'],
		['[tls] certificate reload failed', 'svelte-adapter-uws', 'runtime.tls'],
		['[primary] worker restart limit reached', 'svelte-adapter-uws', 'runtime.primary'],
		['[worker 3] shutdown hook failed', 'svelte-adapter-uws', 'runtime.worker'],
		['[pressure] listener failed', 'svelte-adapter-uws', 'runtime.pressure'],
		['[group lobby] onJoin failed', 'svelte-adapter-uws', 'plugins.groups'],
		['[extensions] postgres idle client error', 'svelte-adapter-uws-extensions', 'runtime.extensions'],
		['[extensions/assert] {"category":"redis.state"}', 'svelte-adapter-uws-extensions', 'runtime.assertion'],
		['[extensions/fatal] {"category":"redis.state"}', 'svelte-adapter-uws-extensions', 'runtime.assertion'],
		['[extensions/devAssert] schema mismatch', 'svelte-adapter-uws-extensions', 'runtime.assertion'],
		['[redis] degraded mode', 'svelte-adapter-uws-extensions', 'runtime.redis'],
		['[redis replay] cleanup failed', 'svelte-adapter-uws-extensions', 'runtime.redis.replay'],
		['[redis stream replay] cleanup failed', 'svelte-adapter-uws-extensions', 'runtime.redis.stream-replay'],
		['[redis/cursor] cleanup failed', 'svelte-adapter-uws-extensions', 'runtime.redis.cursor'],
		['[postgres] idle client error', 'svelte-adapter-uws-extensions', 'runtime.postgres'],
		['[postgres replay] cleanup failed', 'svelte-adapter-uws-extensions', 'runtime.postgres.replay'],
		['[postgres tasks] listener failed', 'svelte-adapter-uws-extensions', 'runtime.postgres.tasks'],
		['[postgres/notify] parse failed', 'svelte-adapter-uws-extensions', 'runtime.postgres.notify'],
		['[redis/smooth] owner unresolved', 'svelte-adapter-uws-extensions', 'runtime.redis.smooth'],
		['[publish-rate] listener failed', 'svelte-adapter-uws-extensions', 'runtime.redis.publish-rate'],
		['[svelte-realtime] reconnecting', 'svelte-realtime', 'runtime.realtime'],
		['[realtime/assert] {"category":"client.state"}', 'svelte-realtime', 'runtime.assertion'],
		['[realtime/fatal] {"category":"client.state"}', 'svelte-realtime', 'runtime.assertion']
	])('parses the legacy compatibility window: %s', (line, source, component) => {
		expect(parseDiagnostic(line)).toMatchObject({ format: 'legacy', record: { source, component } });
	});

	it.each([
		['svelte-adapter-bunserve', 'runtime.adapter', 'warn'],
		['adapter-bunserve', 'runtime.adapter', 'warn'],
		['svelte-adapter-bunserve/runtime.worker', 'runtime.worker', 'error']
	])('attributes the Bun adapter legacy prefix %s', (prefix, component, severity) => {
		expect(parseDiagnostic(`[${prefix}] listener failed`, { defaultSeverity: 'error' })).toMatchObject({
			format: 'legacy', record: {
				source: 'svelte-adapter-bunserve', component, severity,
				event: 'diagnostic.legacy', message: 'listener failed', attributes: { legacyPrefix: prefix }
			}
		});
	});

	it.each(['', 'runtime..worker', 'runtime/worker', 'runtime worker'])(
		'rejects an invalid Bun legacy component %s', (component) => {
			expect(parseDiagnostic(`[svelte-adapter-bunserve/${component}] listener failed`)).toBeNull();
		}
	);

	it.each([
		['svelte-adapter-ws', 'runtime.adapter', 'warn'],
		['adapter-ws', 'runtime.adapter', 'warn'],
		['svelte-adapter-ws/runtime.worker', 'runtime.worker', 'error'],
		['svelte-adapter-ws/runtime.tls', 'runtime.tls', 'error']
	])('attributes the ws adapter legacy prefix %s', (prefix, component, severity) => {
		expect(parseDiagnostic(`[${prefix}] listener failed`, { defaultSeverity: 'error' })).toMatchObject({
			format: 'legacy', record: {
				source: 'svelte-adapter-ws', component, severity,
				event: 'diagnostic.legacy', message: 'listener failed', attributes: { legacyPrefix: prefix }
			}
		});
	});

	it.each([
		'svelte-adapter-wsx', 'adapter-wsx', 'adapter-ws/runtime.worker', 'svelte-adapter-ws/',
		'svelte-adapter-ws/tls', 'svelte-adapter-ws/runtime..worker', 'svelte-adapter-ws/runtime/worker', 'svelte-adapter-ws/runtime worker'
	])('rejects the near-miss ws adapter prefix %s', (prefix) => {
		expect(parseDiagnostic(`[${prefix}] listener failed`)).toBeNull();
	});

	it('keeps the bare ws, tls, primary and pressure lines attributed to this package', () => {
		for (const prefix of ['ws', 'tls', 'primary', 'pressure']) {
			expect(parseDiagnostic(`[${prefix}] listener failed`)?.record.source, prefix).toBe('svelte-adapter-uws');
		}
	});

	it('publishes the legacy prefix table that parseDiagnostic applies', () => {
		const published = JSON.parse(readFileSync(new URL('../docs/legacy-diagnostic-prefixes.v1.json', import.meta.url), 'utf8'));
		expect(published, 'run node scripts/generate-legacy-diagnostics.js').toEqual(legacyDiagnosticPrefixes());
		expect(published.schemaVersion).toBe(1);
		const seen = new Set();
		for (const row of published.prefixes) {
			expect(seen.has(row.prefix), row.prefix).toBe(false);
			seen.add(row.prefix);
			expect(parseDiagnostic(`[${row.prefix}] listener failed`), row.prefix).toMatchObject({
				format: 'legacy',
				record: { source: row.source, component: row.component, event: row.event, severity: row.severity }
			});
		}
		// One line per family, keyed by the published pattern: a family row the
		// parser no longer applies, or a new one without a sample, fails here.
		const samples = {
			'^svelte-adapter-uws\\/(.+)$': ['svelte-adapter-uws/runtime.listener', 'runtime.listener'],
			'^svelte-adapter-bunserve\\/(.+)$': ['svelte-adapter-bunserve/runtime.listener', 'runtime.listener'],
			'^svelte-adapter-ws\\/(.+)$': ['svelte-adapter-ws/runtime.listener', 'runtime.listener'],
			'^worker \\d+$': ['worker 7', 'runtime.worker'],
			'^group .+$': ['group lobby', 'plugins.groups'],
			'^(redis|postgres)\\/([a-z0-9._-]+)$': ['postgres/notify', 'runtime.postgres.notify']
		};
		expect(published.families.map(family => family.pattern)).toEqual(Object.keys(samples));
		for (const family of published.families) {
			const [prefix, component] = samples[family.pattern];
			expect(new RegExp(family.pattern).test(prefix), family.pattern).toBe(true);
			expect(parseDiagnostic(`[${prefix}] listener failed`, { defaultSeverity: 'error' }), prefix).toMatchObject({
				format: 'legacy', record: { source: family.source, component, event: family.event, severity: 'error' }
			});
		}
	});

	it('rejects unknown and prefix/record disagreement', () => {
		expect(parseDiagnostic('[other] nope')).toBeNull();
		const line = formatDiagnostic({
			source: 'svelte-realtime', component: 'runtime.client', event: 'socket.closed',
			severity: 'warn', message: 'closed'
		});
		expect(parseDiagnostic(line.replace('severity=warn', 'severity=error'))).toBeNull();
		expect(parseDiagnostic(line.replace('] closed {', '] different text {'))).toBeNull();
	});

	it.each([
		['overlong message', (line) => line.replace(/\] closed (\{"schemaVersion")/, '] ' + 'x'.repeat(513) + ' $1').replace('"message":"closed"', '"message":"' + 'x'.repeat(513) + '"')],
		['controlled message', (line) => line.replace(/\] closed (\{"schemaVersion")/, '] closed\nagain $1').replace('"message":"closed"', '"message":"closed\\nagain"')],
		['empty occurredAt', (line) => line.replace('"occurredAt":null', '"occurredAt":""')],
		['missing attributes', (line) => line.replace(',"attributes":null', '')]
	])('rejects malformed canonical records: %s', (_label, mutate) => {
		const line = formatDiagnostic({
			source: 'svelte-realtime', component: 'runtime.client', event: 'socket.closed',
			severity: 'warn', message: 'closed'
		});
		expect(parseDiagnostic(mutate(line))).toBeNull();
	});

	it('parses back a long message whichever character the length cut lands on', () => {
		// A space placed at each position around the 512-character cut: every
		// formatted line must parse, and the message it carries must be a fixed
		// point of the normalizer the parser checks it against.
		for (let at = 505; at <= 515; at++) {
			const message = 'x'.repeat(at) + ' ' + 'y'.repeat(600 - at);
			const line = formatDiagnostic({
				source: 'svelte-adapter-uws',
				component: 'runtime.listener',
				event: 'runtime.listen.failed',
				severity: 'error',
				message
			});
			const parsed = parseDiagnostic(line);
			expect(parsed?.format, `cut near a space at ${at}`).toBe('canonical');
			expect(parsed.record.message.endsWith(' ')).toBe(false);
			expect(parsed.record.message.length).toBeLessThanOrEqual(512);
		}
	});

	it('escapes JavaScript line separators in the JSON suffix', () => {
		const line = formatDiagnostic({
			source: 'svelte-realtime', component: 'runtime.client', event: 'socket.closed',
			severity: 'warn', message: 'closed', attributes: { value: 'a\u2028b\u2029c' }
		});
		expect(line).not.toContain('\u2028');
		expect(line).not.toContain('\u2029');
		expect(line).toContain('\\u2028');
		expect(line).toContain('\\u2029');
		expect(parseDiagnostic(line)?.record.attributes).toEqual({ value: 'a\u2028b\u2029c' });
	});

	it('keeps C0, C1, bidi controls, and right-to-left fields inert on the physical line', () => {
		const hostile = String.fromCodePoint(
			0,
			0x85,
			0x61c,
			0x202e,
			0x2066,
			0x5e9,
			0x5dc,
			0x5d5,
			0x5dd
		);
		const line = formatDiagnostic({
			source: 'svelte-realtime',
			component: 'runtime.client',
			event: 'socket.closed',
			severity: 'warn',
			message: 'external=' + hostile,
			attributes: { path: hostile }
		});
		expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
		expect(line).not.toContain(String.fromCodePoint(0x5e9));
		for (const escaped of ['\\u0000', '\\u0085', '\\u061c', '\\u202e', '\\u2066', '\\u05e9']) {
			expect(line).toContain(escaped);
		}
		expect(parseDiagnostic(line)?.record).toMatchObject({
			message: 'external=\\u0000\\u0085\\u061c\\u202e\\u2066\\u05e9\\u05dc\\u05d5\\u05dd',
			attributes: { path: hostile }
		});
		expect(parseDiagnostic(line.replace('\\u202e', String.fromCodePoint(0x202e)))).toBeNull();
	});
});
