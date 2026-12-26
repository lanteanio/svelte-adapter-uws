import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('types only the worker and connection capabilities the test server supplies', () => {
	const fixture = fileURLToPath(new URL('./testing-platform-consumer.mts', import.meta.url));
	const source = `
import type { PortableWebSocket, WebSocket, WebSocketHandler, SubscribeDenialReason as ServerReason } from 'svelte-adapter-uws';
import type { SubscribeDenialReason as ClientReason } from 'svelte-adapter-uws/client';
import { createTestServer, type TestWebSocketHandler } from '../src/testing.js';
import { createChannel } from 'svelte-adapter-uws/plugins/channels';
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';
import { createGroup } from 'svelte-adapter-uws/plugins/groups';
import { createMiddleware } from 'svelte-adapter-uws/plugins/middleware';
import { createPresence } from 'svelte-adapter-uws/plugins/presence';
import { createRateLimit } from 'svelte-adapter-uws/plugins/ratelimit';
import { authorizeReplay, createReplay } from 'svelte-adapter-uws/plugins/replay';
import { createRevocation } from 'svelte-adapter-uws/plugins/revocation';

const transient: ServerReason = 'INTERNAL_ERROR';
declare const serverReason: ServerReason, clientReason: ClientReason;
const incoming: ClientReason = serverReason;
const outgoing: ServerReason = clientReason;
// @ts-expect-error Custom hook text is outside the canonical denial codes.
const custom: ServerReason = 'CUSTOM';

// An async callback is assignable even to a void-only hook. Check the
// declared return values themselves on both public handler types.
type Hook = 'open' | 'message' | 'drain' | 'close';
type Results<T extends Partial<Record<Hook, (...args: any[]) => unknown>>> = {
	[K in Hook]: ReturnType<NonNullable<T[K]>>;
};
declare const returns: Record<Hook, void | Promise<void>>;
const productionResults: Results<WebSocketHandler> = returns;
const testingResults: Results<TestWebSocketHandler> = returns;
const asyncHooks = {
	open: async () => {},
	message: async () => {},
	drain: async () => {},
	close: async () => {}
} satisfies WebSocketHandler;
await createTestServer({ handler: asyncHooks });

function join(ws: PortableWebSocket<{ id: string }>) {
	ws.cork(() => { if (!ws.isSubscribed('room') && ws.getBufferedAmount() === 0) ws.subscribe(ws.getUserData().id); });
	ws.send('hi'); ws.publish('room', 'hi'); ws.unsubscribe('room'); ws.end(1000, 'bye'); ws.close();
	// @ts-expect-error Only some transports can ping.
	ws.ping();
}
const portableHooks: WebSocketHandler<{ id: string }> = {
	open(ws: PortableWebSocket<{ id: string }>, { platform }) {
		join(ws);
		platform.send(ws, 'room', 'x', 1);
		platform.prepareSend('room', 'x', 1)(ws);
		platform.publishWire('room', 'x', 1, { capability: 'x:1', schemaVersion: 1, encode: () => null }, { excludeWs: ws });
		platform.subscribe(ws, 'room').then(() => platform.publishGame(ws, 'room', 'x'));
		// What the platform hands out is the whole socket.
		platform.forEachSubscriber('room', (each) => { each.ping(); });
	},
	message(ws) { join(ws); ws.ping(); }
};
const presence = createPresence(), cursors = createCursor(), replay = createReplay();
const group = createGroup('lobby', { onJoin: (member) => { member.ping(); } });
const limiter = createRateLimit({ points: 1, interval: 1000, keyBy: (each) => each.getRemoteAddress().byteLength });
const revocation = createRevocation<{ id: string }>({ key: (user) => user.id });
const pluginHooks: WebSocketHandler<{ id: string }> = {
	async open(ws: PortableWebSocket<{ id: string }>, { platform }) {
		revocation.hooks.open(ws);
		revocation.revoke('a', { keep: ws });
		createChannel('todos', { created: (data) => data }).send(platform, ws, 'created', 1);
		presence.join(ws, 'room', platform);
		presence.hooks.subscribe(ws, 'room', { platform });
		cursors.hooks.subscribe(ws, 'room', { platform });
		await cursors.attach(ws, 'room', platform);
		group.join(ws, platform);
		limiter.consume(ws);
		replay.replay(ws, 'room', 0, platform);
		await authorizeReplay(ws, 'room', platform, () => {});
		(await createMiddleware().run(ws, { topic: 'room', event: 'x' }, platform))?.ws.ping();
	},
	subscribe: presence.hooks.subscribe,
	close: cursors.hooks.close
};
// @ts-expect-error The user data has to be named, as uWebSockets.js has it.
type Bare = WebSocket;
// @ts-expect-error So it has to be here.
type PortableBare = PortableWebSocket;

const handler: TestWebSocketHandler<{ account: string }> = {
	init({ platform }) {
		const wall: number = platform.now();
		// @ts-expect-error Worker callbacks have no request ID.
		platform.requestId;
		// @ts-expect-error The test server has no pressure sampler.
		platform.onPressure(() => {});
	},
	shutdown({ platform }) {
		// @ts-expect-error Shutdown is worker scoped.
		platform.requestId;
	},
	message(ws, { platform }) {
		const id: string = platform.requestId;
		const account: string = ws.getUserData().account;
		const stamp: { wall: number; logical: number; nodeId: string } = platform.hlc();
		// @ts-expect-error Connection callbacks have no publish-rate sampler.
		platform.onPublishRate(() => {});
	}
};
await createTestServer({ handler });
const server = await createTestServer({ handler: {
	open(ws, ctx) {
		const id: string = ctx.platform.requestId;
		const bytes: Uint8Array = ctx.platform.random.bytes(3);
		const mounted: TestWebSocketHandler<{ account: string }>['message'] = ctx.message;
		// @ts-expect-error The mounted hook attestation is read-only.
		ctx.message = mounted;
		type AttestedPlatform = Parameters<NonNullable<typeof ctx.message>>[1]['platform'];
		const attestedPlatform = null as unknown as AttestedPlatform;
		// @ts-expect-error The attested message hook platform excludes production-only samplers.
		attestedPlatform.onPressure(() => {});
		// @ts-expect-error The attested message hook platform excludes publish-rate samplers.
		attestedPlatform.onPublishRate(() => {});
		// @ts-expect-error Inferred callbacks also exclude pressure subscriptions.
		ctx.platform.onPressure(() => {});
	},
	drain(ws, ctx) {
		const id: string = ctx.platform.requestId;
		// @ts-expect-error DrainContext does not expose open-time message attestation.
		ctx.message;
		// @ts-expect-error Drain callbacks exclude pressure subscriptions.
		ctx.platform.onPressure(() => {});
	},
	close(ws, ctx) {
		const reason: ArrayBuffer = ctx.message;
		const len: number = ctx.message.byteLength;
		const id: string = ctx.platform.requestId;
		// @ts-expect-error Close callbacks exclude pressure subscriptions.
		ctx.platform.onPressure(() => {});
	},
	init({ platform }) {
		// @ts-expect-error Inferred worker callbacks have no request ID.
		platform.requestId;
	}
} });
const wall: number = server.platform.now();
// @ts-expect-error The returned worker platform has no request ID.
server.platform.requestId;
// @ts-expect-error The returned worker platform has no sampler subscriptions.
server.platform.onPublishRate(() => {});
`;
	let previousProgram;
	for (const exactOptionalPropertyTypes of [false, true]) {
		const options = {
			strict: true, exactOptionalPropertyTypes, noEmit: true, skipLibCheck: true,
			module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, types: []
		};
		const host = ts.createCompilerHost(options);
		const getSource = host.getSourceFile;
		const isFixture = path => path.replaceAll('\\', '/') === fixture.replaceAll('\\', '/');
		host.getSourceFile = (path, ...args) => isFixture(path)
			? ts.createSourceFile(path, source, options.target)
			: getSource(path, ...args);
		const program = ts.createProgram([fixture], options, host, previousProgram);
		previousProgram = program;
		const diagnostics = ts.getPreEmitDiagnostics(program);
		expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
			getCanonicalFileName: path => path, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n'
		}), `exactOptionalPropertyTypes=${exactOptionalPropertyTypes}`).toBe('');
	}
}, 30_000);
