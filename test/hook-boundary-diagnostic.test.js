import { describe, it, expect, vi, afterEach } from 'vitest';
import { runMessageHook, runOpenHook, runDrainHook, runCloseHook } from '../src/runtime/utils/hook-boundary.js';
import {
	reportShutdownHookError,
	reportDeferredUpgradeError,
	reportSubscribeHookError,
	reportSubscribeBatchHookError,
	reportSubscribeBatchResultError,
	reportResumeHookError,
	reportResumeHookReadError
} from '../src/runtime/utils/hook-failure-diagnostic.js';
import { privateValueMetadata } from '../src/runtime/utils/observability-privacy.js';
import { emitOperationalEvent, parseDiagnostic, setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../src/runtime/error-registry.js';

const TOPIC_META = privateValueMetadata('room:diagnostic', 'topic');

const HOOKS = [
	{ name: 'message', id: ADAPTER_ERROR_IDS.MESSAGE_HOOK, event: 'ws.message-hook.threw', component: 'runtime.websocket', run: runMessageHook, reason: 'Message handler error' },
	{ name: 'open', id: ADAPTER_ERROR_IDS.OPEN_HOOK, event: 'ws.open-hook.threw', component: 'runtime.websocket', run: runOpenHook, reason: 'Open handler error' },
	{ name: 'drain', id: ADAPTER_ERROR_IDS.DRAIN_HOOK, event: 'ws.drain-hook.threw', component: 'runtime.websocket', run: runDrainHook, reason: 'Drain handler error' },
	{ name: 'close', id: ADAPTER_ERROR_IDS.CLOSE_HOOK, event: 'ws.close-hook.threw', component: 'runtime.websocket', run: runCloseHook, reason: null }
];
const REPORTERS = [
	...HOOKS,
	{ name: 'shutdown', id: ADAPTER_ERROR_IDS.WS_SHUTDOWN_HOOK_THREW, event: 'ws.shutdown-hook.threw', component: 'runtime.websocket', report: reportShutdownHookError },
	{ name: 'deferred', id: ADAPTER_ERROR_IDS.UPGRADE_DEFERRED, event: 'ws.upgrade.deferred-failed', component: 'runtime.websocket', report: reportDeferredUpgradeError },
	{ name: 'subscribe', id: ADAPTER_ERROR_IDS.SUBSCRIBE_HOOK, event: 'subscribe.hook-failed', component: 'runtime.subscribe', report: reportSubscribeHookError },
	{ name: 'subscribeBatch', id: ADAPTER_ERROR_IDS.SUBSCRIBE_BATCH_HOOK, event: 'subscribe.batch-hook-failed', component: 'runtime.subscribe', report: reportSubscribeBatchHookError },
	{ name: 'subscribeBatchResult', id: ADAPTER_ERROR_IDS.SUBSCRIBE_BATCH_RESULT, event: 'subscribe.batch-result-read-failed', component: 'runtime.subscribe', report: reportSubscribeBatchResultError },
	{ name: 'resume', id: ADAPTER_ERROR_IDS.RESUME_HOOK, event: 'resume.hook-failed', component: 'runtime.resume', report: reportResumeHookError },
	{ name: 'resumeRead', id: ADAPTER_ERROR_IDS.RESUME_HOOK_READ, event: 'resume.hook-read-failed', component: 'runtime.resume', report: (err) => reportResumeHookReadError(TOPIC_META, err), extraAttributes: { topic: TOPIC_META } }
];

afterEach(() => {
	setOperationalEventSink(null);
	vi.restoreAllMocks();
});

async function fail(entry, value, ws = { end: vi.fn() }, reject = false) {
	if (entry.report) entry.report(value);
	else {
		const hook = reject ? () => Promise.reject(value) : () => { throw value; };
		if (entry.name === 'message') await entry.run(hook, ws, {});
		else entry.run({ [entry.name]: hook }, ws, {});
	}
	await Promise.resolve();
	await Promise.resolve();
	return ws;
}

function privateError() {
	return Object.assign(new Error('private-message-marker'), {
		name: 'private-name-marker', code: 'private-code-marker',
		privateMarker: 'private-property-marker', stack: 'private-stack-marker'
	});
}

function consoleRecords(error) {
	return error.mock.calls.map(call => {
		expect(call).toHaveLength(1);
		const parsed = parseDiagnostic(call[0]);
		expect(parsed?.format).toBe('canonical');
		return parsed.record;
	});
}

it.each(['throttle', 'debounce'])('a failed delayed %s publish gives the sink its error and prints none of it', async (name) => {
	const limiter = (await import('../src/plugins/throttle/server.js'))[name](5);
	const failing = (events) => async () => {
		let calls = 0;
		const platform = { publish() { if (name === 'debounce' || ++calls > 1) throw privateError(); } };
		limiter.publish(platform, 'topic', 'event', 1);
		limiter.publish(platform, 'topic', 'event', 2);
		await vi.waitFor(() => expect(events()).toBe(1));
	};
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	await failing(() => error.mock.calls.length)();
	expect(consoleRecords(error)[0].attributes).toEqual({ errorId: 'ADAPTER-ERR-THROTTLE-PUBLISH', path: name });
	expect(JSON.stringify(error.mock.calls)).not.toContain('private-');
	const seen = [];
	setOperationalEventSink((record) => { seen.push(record); });
	await failing(() => seen.length)();
	const { name: type, code, message } = privateError();
	expect(seen[0].attributes).toEqual({ errorId: 'ADAPTER-ERR-THROTTLE-PUBLISH', path: name, error: { name: type, code, message } });
	expect(error).toHaveBeenCalledTimes(1);
});

for (const entry of REPORTERS) {
	describe(entry.event, () => {
		it('sends one bounded projection to the configured sink without retaining the thrown value', async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const events = [];
			setOperationalEventSink(record => { events.push(record); });
			const original = privateError();
			await fail(entry, original);
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({ source: 'svelte-adapter-uws', component: entry.component, event: entry.event, severity: 'error', dataClass: 'application' });
			expect(events[0].attributes).toEqual({ ...(entry.extraAttributes ?? {}), errorId: entry.id, error: { name: original.name, code: original.code, message: original.message } });
			expect(events[0].attributes.error).not.toBe(original);
			expect(JSON.stringify(events[0])).not.toMatch(/private-property-marker|private-stack-marker/);
			expect(error).not.toHaveBeenCalled();
		});

		it('prints only stable identity by default, excluding every application error field', async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			await fail(entry, privateError());
			const records = consoleRecords(error);
			expect(records).toHaveLength(1);
			expect(records[0].event).toBe(entry.event);
			expect(records[0].dataClass).toBe('operational');
			expect(records[0].attributes).toEqual({ errorId: entry.id });
			expect(JSON.stringify(error.mock.calls)).not.toContain('private-');
		});

		for (const rejects of [false, true]) {
			it('contains a sink that ' + (rejects ? 'rejects' : 'throws') + ', including hostile attribute mutation', async () => {
				const error = vi.spyOn(console, 'error').mockImplementation(() => {});
				const sink = vi.fn(record => {
					Object.defineProperty(record.attributes, 'errorId', { get() { throw new Error('private-mutated-id'); } });
					Object.defineProperty(record.attributes, 'toJSON', { value() { return { privateMarker: 'private-mutated-json' }; } });
					if (rejects) return Promise.reject(new Error('private-sink-rejection'));
					throw new Error('private-sink-throw');
				});
				setOperationalEventSink(sink);
				const ws = await fail(entry, privateError());
				expect(sink).toHaveBeenCalledTimes(1);
				const records = consoleRecords(error);
				expect(records.map(record => record.event)).toEqual([entry.event, 'operational.sink.failed']);
				expect(records[0].attributes).toEqual({ errorId: entry.id });
				expect(JSON.stringify(error.mock.calls)).not.toContain('private-');
				if (entry.reason) expect(ws.end).toHaveBeenCalledWith(1011, entry.reason);
			});
		}

		it('survives a throwing console and continues connection or queue cleanup', async () => {
			vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('logger unavailable'); });
			const ws = { end: vi.fn() };
			let cleaned = false;
			await fail(entry, privateError(), ws);
			cleaned = true;
			expect(cleaned).toBe(true);
			if (entry.reason) expect(ws.end).toHaveBeenCalledWith(1011, entry.reason);
			else expect(ws.end).not.toHaveBeenCalled();
		});

		it('captures hostile fields once, bounds primitive output and never reads private properties', async () => {
			const events = [], reads = { name: 0, code: 0, message: 0 };
			setOperationalEventSink(record => { events.push(record); });
			const value = new Proxy({}, { get(_target, key) {
				if (key === 'name') { reads.name++; return reads.name === 1 ? 'n'.repeat(100) : { slice() { return { privateMarker: true }; } }; }
				if (key === 'code') { reads.code++; return { toString() { return 'c'.repeat(100); } }; }
				if (key === 'message') { reads.message++; return '\ud800'.repeat(600); }
				throw new Error('private unexpected property ' + String(key));
			} });
			await fail(entry, value);
			expect(reads).toEqual({ name: 1, code: 1, message: 1 });
			expect(events).toHaveLength(1);
			expect(events[0].attributes.error).toEqual({ name: 'n'.repeat(80), code: 'c'.repeat(80), message: '\ud800'.repeat(512) });
		});

		it('contains getters, revoked proxies and throwing conversions without losing the event', async () => {
			const events = [];
			setOperationalEventSink(record => { events.push(record); });
			const revoked = Proxy.revocable({}, {}); revoked.revoke();
			for (const value of [
				new Proxy({}, { get() { throw new Error('private getter'); } }),
				revoked.proxy,
				{ name: { slice() { throw new Error('private arbitrary slice'); } }, code: { toString() { throw new Error('private code'); } }, message: { toString() { throw new Error('private message'); } } }
			]) await fail(entry, value);
			expect(events).toHaveLength(3);
			for (const event of events) expect(event.attributes.error).toEqual({ name: 'Error', code: null, message: 'Uninspectable thrown value' });
		});

		it('retains bounded plain-object and primitive formatting in a configured sink', async () => {
			const events = [];
			setOperationalEventSink(record => { events.push(record); });
			for (const value of [{ name: 'Plain', code: 42, message: 'text' }, 'thrown text', 42, null]) await fail(entry, value);
			expect(events.map(event => event.attributes.error)).toEqual([
				{ name: 'Plain', code: '42', message: 'text' },
				{ name: 'Error', code: null, message: 'thrown text' },
				{ name: 'Error', code: null, message: '42' },
				{ name: 'Error', code: null, message: 'null' }
			]);
		});
	});
}

for (const entry of HOOKS) {
	it(entry.event + ' reports one asynchronous rejection and preserves its containment', async () => {
		const events = [];
		setOperationalEventSink(record => { events.push(record); });
		const ws = await fail(entry, new Error('rejected'), undefined, true);
		expect(events).toHaveLength(1);
		if (entry.reason) expect(ws.end).toHaveBeenCalledWith(1011, entry.reason);
		else expect(ws.end).not.toHaveBeenCalled();
	});
}

it('the message boundary retains its close fallback', async () => {
	setOperationalEventSink(() => {});
	const ws = { close: vi.fn() };
	await runMessageHook(() => { throw new Error('late'); }, ws, {});
	expect(ws.close).toHaveBeenCalledWith(1011, 'Message handler error');
});

it('healthy hooks retain arguments, receiver and silence', async () => {
	const sink = vi.fn(), error = vi.spyOn(console, 'error').mockImplementation(() => {});
	setOperationalEventSink(sink);
	const ws = { end: vi.fn() }, context = {};
	const message = vi.fn();
	await runMessageHook(message, ws, context);
	expect(message).toHaveBeenCalledWith(ws, context);
	for (const entry of HOOKS.filter(entry => entry.name !== 'message')) {
		const holder = { [entry.name](socket, ctx) { expect(this).toBe(holder); expect(socket).toBe(ws); expect(ctx).toBe(context); } };
		entry.run(holder, ws, context);
		entry.run({}, ws, context);
	}
	expect(ws.end).not.toHaveBeenCalled();
	expect(sink).not.toHaveBeenCalled();
	expect(error).not.toHaveBeenCalled();
});

it('preserves error attributes on other operational events', () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	emitOperationalEvent({ source: 'svelte-adapter-uws', component: 'runtime.pressure', event: 'pressure.listener-failed', severity: 'error', attributes: { error: { name: 'Error', code: null, message: 'configured pressure failure' } } });
	expect(consoleRecords(error)[0].attributes.error.message).toBe('configured pressure failure');
});

it('preserves same-named events belonging to another source or component', () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	for (const [source, component] of [['application', 'runtime.websocket'], ['svelte-adapter-uws', 'application.hooks']]) {
		emitOperationalEvent({ source, component, event: 'ws.open-hook.threw', severity: 'error', attributes: { detail: 'application event' } });
	}
	expect(consoleRecords(error).map(record => record.attributes)).toEqual([{ detail: 'application event' }, { detail: 'application event' }]);
});
