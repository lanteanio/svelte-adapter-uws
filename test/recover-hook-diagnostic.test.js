import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { hasUWS } from './helpers/real-runtime.js';
import uws from '../src/vite.js';
import { reportRecoverHookError } from '../src/runtime/utils/recover-hook-diagnostic.js';
import { parseDiagnostic, setOperationalEventSink } from '../src/runtime/diagnostic.js';

const hostileModes = ['changing-null', 'changing-private', 'getter-throws', 'proxy-throws', 'coercion-throws'];
function recoverFailure(mode) {
	const failure = { name: 'RecoverFailure', code: 'BACKFILL_UNAVAILABLE', message: 'backfill unavailable', stack: 'private-recover-stack', detail: 'private-recover-driver' };
	if (mode === 'changing-null' || mode === 'changing-private') {
		let reads = 0;
		Object.defineProperty(failure, 'name', { get() {
			if (reads++ === 0) return 'RecoverFailure';
			return mode === 'changing-null' ? null : { slice() { return { secret: 'private-recover-slice' }; } };
		} });
	}
	if (mode === 'getter-throws') for (const key of ['name', 'code', 'message']) Object.defineProperty(failure, key, { get() { throw new Error('private-recover-getter'); } });
	if (mode === 'proxy-throws') return new Proxy(failure, { get() { throw new Error('private-recover-proxy'); } });
	if (mode === 'coercion-throws') {
		const hostile = { [Symbol.toPrimitive]() { throw new Error('private-recover-coercion'); } };
		failure.code = hostile; failure.message = hostile;
	}
	return failure;
}
function expectedFailure(mode) {
	return { name: ['getter-throws', 'proxy-throws'].includes(mode) ? 'Error' : 'RecoverFailure', code: ['getter-throws', 'proxy-throws', 'coercion-throws'].includes(mode) ? null : 'BACKFILL_UNAVAILABLE', message: ['getter-throws', 'proxy-throws', 'coercion-throws'].includes(mode) ? 'Uninspectable thrown value' : 'backfill unavailable' };
}

let disposeSink;
afterEach(() => { disposeSink?.(); disposeSink = null; vi.restoreAllMocks(); });

describe('recover-hook operational diagnostics', () => {
	it('bounds the projected fields and lets the configured sink redact the message', () => {
		const delivered = [], redacted = [];
		disposeSink = setOperationalEventSink(record => {
			delivered.push(record);
			redacted.push({ ...record, attributes: { ...record.attributes, error: { ...record.attributes.error, message: '[redacted]' } } });
		});
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const failure = { name: 'n'.repeat(100), code: 'c'.repeat(100), message: 'm'.repeat(600), stack: 'private-recover-stack', driver: { details: 'private-recover-driver' } };
		reportRecoverHookError(failure);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toMatchObject({ source: 'svelte-adapter-uws', component: 'runtime.resume', event: 'ws.recover-hook.threw', severity: 'error', dataClass: 'application', attributes: { errorId: 'ADAPTER-ERR-RECOVER-HOOK' } });
		expect(delivered[0].attributes.error).toEqual({ name: 'n'.repeat(80), code: 'c'.repeat(80), message: 'm'.repeat(512) });
		expect(JSON.stringify(delivered)).not.toContain('private-recover');
		expect(redacted[0].attributes.error.message).toBe('[redacted]');
		expect(consoleError).not.toHaveBeenCalled();
	});

	it('prints the stable error id without the application projection by default', () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		reportRecoverHookError(Object.assign(new Error('private-recover-message'), { stack: 'private-recover-stack', detail: 'private-recover-driver' }));
		expect(consoleError).toHaveBeenCalledTimes(1);
		expect(consoleError.mock.calls[0]).toHaveLength(1);
		const record = parseDiagnostic(consoleError.mock.calls[0][0]).record;
		expect(record).toMatchObject({ event: 'ws.recover-hook.threw', dataClass: 'operational' });
		expect(record.attributes).toEqual({ errorId: 'ADAPTER-ERR-RECOVER-HOOK' });
		expect(consoleError.mock.calls[0][0]).not.toContain('private-recover');
	});

	for (const mode of ['plain', ...hostileModes]) it.each(['subscribe', 'subscribe-batch'])('development %s ' + mode + ' failures reach the sink and preserve live delivery', async type => {
		const events = [];
		disposeSink = setOperationalEventSink(record => events.push(record));
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const failure = recoverFailure(mode);
		const handler = {
			resume() { throw failure; },
			message(_ws, { platform }) { platform.publish('recover-room', 'live', { value: 'kept' }); }
		};
		const plugin = uws({ allowedOrigins: '*', handler: '/virtual-recover-handler' });
		const httpServer = createServer();
		await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
		let ws;
		try {
			const afterConfigure = await plugin.configureServer({ httpServer, middlewares: { stack: [], use() {} }, config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} }, async ssrLoadModule() { return { default: handler, ...handler }; } });
			afterConfigure?.();
			ws = new WebSocket('ws://127.0.0.1:' + httpServer.address().port + '/ws');
			const frames = [];
			ws.on('message', data => { frames.push(JSON.parse(data.toString())); });
			await once(ws, 'open');
			const topics = type === 'subscribe' ? ['recover-room'] : ['recover-room', 'recover-extra'];
			ws.send(JSON.stringify({ type, ...(type === 'subscribe' ? { topic: topics[0] } : { topics }), ref: 17, recover: type === 'subscribe' ? { offset: 0 } : Object.fromEntries(topics.map(topic => [topic, { offset: 0 }])) }));
			await expect.poll(() => frames.filter(frame => frame.type === 'subscribed' && frame.ref === 17).map(frame => frame.topic).sort()).toEqual(topics.sort());
			const failures = events.filter(record => record.event === 'ws.recover-hook.threw');
			expect(failures).toHaveLength(1);
			expect(failures[0]).toMatchObject({ dataClass: 'application', attributes: { errorId: 'ADAPTER-ERR-RECOVER-HOOK', error: expectedFailure(mode) } });
			expect(JSON.stringify(failures)).not.toContain('private-recover');
			expect(consoleError).not.toHaveBeenCalled();
			ws.send('{"type":"publish-live"}');
			await expect.poll(() => frames.find(frame => frame.event === 'live')?.data).toEqual({ value: 'kept' });
			expect(frames.filter(frame => frame.event === 'truncated').map(frame => frame.topic).sort()).toEqual(topics.map(topic => '__replay:' + topic));
		} finally {
			ws?.terminate();
			await new Promise(resolve => httpServer.close(resolve));
		}
	}, 30000);
	for (const mode of hostileModes) it.skipIf(!hasUWS).each(['subscribe', 'subscribe-batch'])('testing %s ' + mode + ' failures reach the sink and preserve live delivery', async type => {
		const { createTestServer } = await import('../src/testing.js');
		const events = [];
		disposeSink = setOperationalEventSink(record => events.push(record));
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const failure = recoverFailure(mode);
		const server = await createTestServer({ handler: { resume() { throw failure; } } });
		const ws = new WebSocket(server.wsUrl);
		const frames = [];
		ws.on('message', data => { frames.push(JSON.parse(data.toString())); });
		try {
			await once(ws, 'open');
			const topics = type === 'subscribe' ? ['recover-room'] : ['recover-room', 'recover-extra'];
			ws.send(JSON.stringify({ type, ...(type === 'subscribe' ? { topic: topics[0] } : { topics }), ref: 23, recover: type === 'subscribe' ? { offset: 0 } : Object.fromEntries(topics.map(topic => [topic, { offset: 0 }])) }));
			await expect.poll(() => frames.filter(frame => frame.type === 'subscribed' && frame.ref === 23).map(frame => frame.topic).sort()).toEqual(topics.sort());
			const failures = events.filter(record => record.event === 'ws.recover-hook.threw');
			expect(failures).toHaveLength(1);
			expect(failures[0].attributes.error).toEqual(expectedFailure(mode));
			expect(Object.keys(failures[0].attributes).sort()).toEqual(['error', 'errorId']);
			expect(JSON.stringify(failures)).not.toContain('private-recover');
			expect(consoleError).not.toHaveBeenCalled();
			server.platform.publish('recover-room', 'live', { value: 'kept' });
			await expect.poll(() => frames.find(frame => frame.event === 'live')?.data).toEqual({ value: 'kept' });
			expect(frames.filter(frame => frame.event === 'truncated').map(frame => frame.topic).sort()).toEqual(topics.map(topic => '__replay:' + topic));
		} finally { ws.terminate(); await server.close(); }
	}, 30000);

});
