import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../src/testing.js';
import { registerIngress } from '../src/runtime/handler/ingress.js';
import { getMountedMessageHook } from '../src/runtime/utils/hook-boundary.js';
import { buildBinaryFrame } from '../src/runtime/wire.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const teardown = [];

afterEach(async () => {
	for (const close of teardown.reverse()) {
		try { await close(); } catch { /* already closed */ }
	}
	teardown.length = 0;
});

function layoutHandler(layout, kind) {
	const policies = new WeakMap();
	const lanes = new WeakMap();
	const contexts = [];

	function dispatch(ws, ctx, policy) {
		ctx.platform.send(ws, 'probe', 'attestation-dispatch', {
			policy,
			cursor: ctx.msg?.type === 'cursor',
			nonEnvelope: ctx.msg === undefined
		});
	}
	function defaultMessage(ws, ctx) { dispatch(ws, ctx, 'default'); }
	function configuredMessage(ws, ctx) { dispatch(ws, ctx, 'configured'); }
	policies.set(defaultMessage, 'default');
	policies.set(configuredMessage, 'configured');

	function createMessage(policy) {
		function customMessage(ws, ctx) { dispatch(ws, ctx, policy); }
		policies.set(customMessage, policy);
		return customMessage;
	}

	const customMessage = createMessage('createMessage');
	function opaqueMessage(ws, ctx) { dispatch(ws, ctx, 'opaque'); }

	function bindOpen(ws, ctx) {
		contexts.push(ctx);
		// The fallback models the old lexical-default binding. It makes every
		// negative case fail if the adapter omits the actual mounted identity.
		const hook = ctx.message ?? defaultMessage;
		lanes.set(ws, { platform: ctx.platform, policy: policies.get(hook) ?? null });
	}
	function delegatedOpen(ws, ctx) {
		return bindOpen.call({ message: defaultMessage }, ws, ctx);
	}

	let open = bindOpen;
	let message = defaultMessage;
	let expected = 'default';
	switch (layout) {
		case 'direct-configured':
			message = configuredMessage;
			expected = 'configured';
			break;
		case 'direct-createMessage':
			message = customMessage;
			expected = 'createMessage';
			break;
		case 'delegated-open':
			open = delegatedOpen;
			message = customMessage;
			expected = 'createMessage';
			break;
		case 'delivery-wrapper':
			message = (ws, ctx) => defaultMessage(ws, ctx);
			expected = null;
			break;
		case 'indirect-delegation':
			open = (ws, ctx) => delegatedOpen(ws, ctx);
			message = customMessage;
			expected = 'createMessage';
			break;
		case 'delegated-open-unprovable':
			open = delegatedOpen;
			message = opaqueMessage;
			expected = null;
			break;
	}

	registerIngress(kind, {
		decode: (payload) => payload.byteLength,
		route(ws, _target, _value, platform, _seq, sendControl) {
			const lane = lanes.get(ws);
			const policy = lane?.platform === platform ? lane.policy : null;
			sendControl(ws, JSON.stringify(policy === null
				? { type: 'attestation-refused' }
				: { type: 'attestation-accepted', policy }));
		}
	});

	return { handler: { open, message }, contexts, expected, opaqueMessage };
}

async function boot(surface, handler) {
	if (surface === 'createTestServer') {
		const server = await createTestServer({ handler });
		teardown.push(() => server.close());
		return server.wsUrl;
	}
	const server = await bootViteDev({ pluginOptions: { allowedOrigins: '*' }, handler, preserveHandler: true });
	teardown.push(() => server.close());
	return `ws://127.0.0.1:${server.port}/ws`;
}

async function waitFor(socket, predicate, timeout = 4000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const hit = socket.frames.find(predicate);
		if (hit) return hit;
		if (Date.now() >= deadline) throw new Error('Timed out waiting for an attestation verdict');
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function connect(url) {
	const ws = new WebSocket(url);
	const frames = [];
	const closed = new Promise((resolve) => {
		ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
	});
	ws.on('message', (data) => {
		try { frames.push(JSON.parse(data.toString())); } catch { /* not JSON */ }
	});
	await new Promise((resolve, reject) => {
		ws.once('open', resolve);
		ws.once('error', reject);
	});
	teardown.push(() => ws.terminate());
	return { ws, frames, closed };
}

async function proveDetailed(url, kind) {
	const client = await connect(url);
	client.ws.send(JSON.stringify({ type: 'hello', caps: ['wire.ingress:1'] }));
	await waitFor(client, (frame) => frame.type === 'ingress-ok');
	client.ws.send(JSON.stringify({
		type: 'ingress-bind', id: 1, kind,
		target: { path: 'probe/__smooth/command', room: [] }
	}));
	await waitFor(client, (frame) => frame.type === 'ingress-bound' && frame.id === 1);
	// No application message has run: this first binary command must use only
	// the policy attested at open.
	client.ws.send(buildBinaryFrame(1, 1, 1, new Uint8Array([1])));
	const verdict = await waitFor(client, (frame) => frame.type === 'attestation-accepted' || frame.type === 'attestation-refused');
	return { client, verdict };
}

async function prove(url, kind) {
	return (await proveDetailed(url, kind)).verdict;
}

async function expectStableDispatch(client, policy) {
	client.ws.send('{"type":"dispatch-probe"}');
	const ordinary = await waitFor(client, (frame) =>
		frame.event === 'attestation-dispatch' && frame.data?.cursor === false && frame.data?.nonEnvelope === false);
	expect(ordinary.data.policy).toBe(policy);

	// Starts with `{"type":` (exact 8-byte control prefix) and fails
	// JSON.parse, exercising the non-envelope early-return dispatch branch
	// against post-open mutation.
	client.ws.send('{"type":');
	const nonEnvelope = await waitFor(client, (frame) =>
		frame.event === 'attestation-dispatch' && frame.data?.cursor === false && frame.data?.nonEnvelope === true);
	expect(nonEnvelope.data.policy).toBe(policy);

	client.ws.send(JSON.stringify({
		type: 'ingress-bind', id: 2, kind: 'cursor.move:1', target: { topic: 'room' }
	}));
	await waitFor(client, (frame) => frame.type === 'ingress-bound' && frame.id === 2);
	const payload = new Uint8Array(16);
	const view = new DataView(payload.buffer);
	view.setFloat64(0, 1.25, false);
	view.setFloat64(8, -2.5, false);
	client.ws.send(buildBinaryFrame(1, 2, 2, payload));
	const cursor = await waitFor(client, (frame) =>
		frame.event === 'attestation-dispatch' && frame.data?.cursor === true);
	expect(cursor.data.policy).toBe(policy);
}

const layouts = [
	'direct-default',
	'direct-configured',
	'direct-createMessage',
	'delegated-open',
	'delivery-wrapper',
	'indirect-delegation',
	'delegated-open-unprovable'
];
const surfaces = [
	...(hasUWS ? ['createTestServer'] : []),
	'vite dev'
];

describe.each(surfaces)('open message attestation on %s', (surface) => {
	it.each(layouts)('%s binds only the attested fixed policy', async (layout) => {
		const kind = `test.smooth.${surface.replaceAll(' ', '-')}.${layout}:1`;
		const { handler, contexts, expected } = layoutHandler(layout, kind);
		const verdict = await prove(await boot(surface, handler), kind);
		if (expected === null) expect(verdict).toEqual({ type: 'attestation-refused' });
		else expect(verdict).toEqual({ type: 'attestation-accepted', policy: expected });
		expect(contexts).toHaveLength(1);
		expect(Object.getOwnPropertyDescriptor(contexts[0], 'message')).toMatchObject({
			enumerable: true,
			writable: false,
			configurable: false
		});
	});

	it.each(['open-mutation', 'getter', 'proxy'])('%s cannot change the attested dispatch target', async (mode) => {
		const kind = `test.smooth.${surface.replaceAll(' ', '-')}.${mode}:1`;
		const fixture = layoutHandler('direct-default', kind);
		const stable = fixture.handler.message;
		let reads = 0;
		if (mode === 'open-mutation') {
			const open = fixture.handler.open;
			fixture.handler.open = (ws, ctx) => {
				const result = open(ws, ctx);
				fixture.handler.message = fixture.opaqueMessage;
				return result;
			};
		} else if (mode === 'getter') {
			Object.defineProperty(fixture.handler, 'message', {
				configurable: true,
				get() {
					reads++;
					return reads === 1 ? stable : fixture.opaqueMessage;
				}
			});
		} else {
			fixture.handler = new Proxy(fixture.handler, {
				get(target, key, receiver) {
					if (key === 'message') {
						reads++;
						return reads === 1 ? stable : fixture.opaqueMessage;
					}
					return Reflect.get(target, key, receiver);
				}
			});
		}

		const { client, verdict } = await proveDetailed(await boot(surface, fixture.handler), kind);
		expect(verdict).toEqual({ type: 'attestation-accepted', policy: 'default' });
		await expectStableDispatch(client, 'default');
		if (mode !== 'open-mutation') expect(reads).toBe(1);
	});

	it('contains a throwing message getter to that connection', async () => {
		const kind = `test.smooth.${surface.replaceAll(' ', '-')}.throwing-getter:1`;
		const fixture = layoutHandler('direct-default', kind);
		const stable = fixture.handler.message;
		let reads = 0;
		Object.defineProperty(fixture.handler, 'message', {
			configurable: true,
			get() {
				reads++;
				if (reads === 1) throw new Error('__ATTESTATION_GETTER_THROWS__');
				return stable;
			}
		});
		const url = await boot(surface, fixture.handler);
		const failed = await connect(url);
		expect(await failed.closed).toEqual({ code: 1011, reason: 'Connection setup failed' });

		const { client, verdict } = await proveDetailed(url, kind);
		expect(verdict).toEqual({ type: 'attestation-accepted', policy: 'default' });
		await expectStableDispatch(client, 'default');
		expect(reads).toBe(2);
	});

	it.each([
		['omitted', undefined],
		['null', null],
		['string', 'not-a-hook'],
		['non-function', { fake: true }]
	])('normalizes %s message export to undefined, refuses binary commands, and ignores frames safely', async (label, value) => {
		const kind = `test.smooth.${surface.replaceAll(' ', '-')}.none-${label}:1`;
		const contexts = [];
		const lanes = new WeakMap();
		registerIngress(kind, {
			decode: (payload) => payload.byteLength,
			route(ws, _target, _value, platform, _seq, sendControl) {
				const lane = lanes.get(ws);
				sendControl(ws, JSON.stringify(lane?.platform === platform && lane.policy !== null
					? { type: 'attestation-accepted', policy: lane.policy }
					: { type: 'attestation-refused' }));
			}
		});
		/** @type {any} */
		const handler = {
			open(ws, ctx) {
				contexts.push(ctx);
				lanes.set(ws, { platform: ctx.platform, policy: typeof ctx.message === 'function' ? 'unexpected' : null });
			}
		};
		const malformed = label !== 'omitted';
		if (malformed && surface === 'createTestServer') {
			await expect(boot(surface, { ...handler, message: value })).rejects.toThrow(/handler\.message.*function/);
		} else if (malformed) handler.message = value;
		const url = await boot(surface, handler);
		// The test server rejects invalid static hooks before listening. Also
		// exercise the live connection if a hook changes after startup.
		if (malformed && surface === 'createTestServer') handler.message = value;
		const { client, verdict } = await proveDetailed(url, kind);
		expect(verdict).toEqual({ type: 'attestation-refused' });
		expect(contexts).toHaveLength(1);
		expect(contexts[0].message).toBeUndefined();
		expect(Object.getOwnPropertyDescriptor(contexts[0], 'message')).toMatchObject({
			enumerable: true,
			writable: false,
			configurable: false
		});
		// Ordinary, non-envelope, and cursor frames are safe no-ops when no hook is mounted.
		client.ws.send('{"type":"dispatch-probe"}');
		client.ws.send('{"type":123}');
		client.ws.send(JSON.stringify({
			type: 'ingress-bind', id: 2, kind: 'cursor.move:1', target: { topic: 'room' }
		}));
		await waitFor(client, (frame) => frame.type === 'ingress-bound' && frame.id === 2);
		const payload = new Uint8Array(16);
		client.ws.send(buildBinaryFrame(1, 2, 2, payload));
		// Confirm the connection stayed open by getting another binary verdict.
		client.ws.send(buildBinaryFrame(1, 1, 3, new Uint8Array([2])));
		await waitFor(client, (frame) => frame.type === 'attestation-refused' && client.frames.filter((f) => f.type === 'attestation-refused').length >= 2);
	});

	it('isolates attested message hooks across connections when handler.message mutates between opens', async () => {
		const kind = `test.smooth.${surface.replaceAll(' ', '-')}.multi-conn:1`;
		const policies = new WeakMap();
		const lanes = new WeakMap();
		function hookA(ws, ctx) {
			ctx.platform.send(ws, 'probe', 'attestation-dispatch', { policy: 'hookA', cursor: ctx.msg?.type === 'cursor', nonEnvelope: ctx.msg === undefined });
		}
		function hookB(ws, ctx) {
			ctx.platform.send(ws, 'probe', 'attestation-dispatch', { policy: 'hookB', cursor: ctx.msg?.type === 'cursor', nonEnvelope: ctx.msg === undefined });
		}
		policies.set(hookA, 'hookA');
		policies.set(hookB, 'hookB');
		registerIngress(kind, {
			decode: (payload) => payload.byteLength,
			route(ws, _target, _value, platform, _seq, sendControl) {
				const lane = lanes.get(ws);
				const policy = lane?.platform === platform ? lane.policy : null;
				sendControl(ws, JSON.stringify(policy === null ? { type: 'attestation-refused' } : { type: 'attestation-accepted', policy }));
			}
		});
		const handler = {
			open(ws, ctx) {
				lanes.set(ws, { platform: ctx.platform, policy: policies.get(ctx.message) ?? null });
			},
			message: hookA
		};
		const url = await boot(surface, handler);
		const first = await proveDetailed(url, kind);
		expect(first.verdict).toEqual({ type: 'attestation-accepted', policy: 'hookA' });

		handler.message = hookB;
		const second = await proveDetailed(url, kind);
		expect(second.verdict).toEqual({ type: 'attestation-accepted', policy: 'hookB' });

		await expectStableDispatch(first.client, 'hookA');
		await expectStableDispatch(second.client, 'hookB');
	});
});

it('fails closed when getMountedMessageHook is queried for an unattested socket', () => {
	expect(getMountedMessageHook({})).toBeUndefined();
});

const itUWS = hasUWS ? it : it.skip;
itUWS('the built runtime keeps the attested hook when open replaces its live export', async () => {
	const server = await startRealRuntime({ variant: 'openmessageattestation' });
	teardown.push(() => server.stop());
	const { client, verdict } = await proveDetailed(server.wsUrl, 'test.smooth.command:1');
	expect(verdict).toEqual({ type: 'attestation-accepted', policy: 'configured' });
	await expectStableDispatch(client, 'configured');
}, 60000);
