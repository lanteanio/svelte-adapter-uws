import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('checks public imports and calls in a strict NodeNext consumer', () => {
	const fixture = fileURLToPath(new URL('./public-values.mts', import.meta.url)).replaceAll('\\', '/');
	const source = `
import type { WebSocket } from 'svelte-adapter-uws';
declare const socket: WebSocket<{ id: string }>;
const userId: string = socket.getUserData().id;
// @ts-expect-error The socket preserves the application's user data type.
const numericId: number = socket.getUserData().id;
import { onShutdown, type ShutdownListener } from 'svelte-adapter-uws/shutdown';
const dispose: () => void = onShutdown(async (reason, { reason: same, signal, deadline }) => {
	const fields: [string, string, AbortSignal | null, number | null] = [reason, same, signal, deadline];
	// @ts-expect-error The server can run without a deadline.
	const bounded: number = deadline;
});
const cleanup: ShutdownListener = () => {};
onShutdown(cleanup);
// @ts-expect-error Cleanup promises must resolve to void.
onShutdown(async () => 1);
import { upgradeResponse } from 'svelte-adapter-uws/upgrade-response';
// @ts-expect-error The brand is private to the helper.
import { upgradeResponseBrand } from 'svelte-adapter-uws/upgrade-response';
import { connect, type ConnectOptions, type ResolveUrlProvider } from 'svelte-adapter-uws/client';
import { connectCore, getCoreConnection, getSendConnection, onReservedEvent, withManagedTopics } from 'svelte-adapter-uws/client/core';
import { connectWebTransport } from 'svelte-adapter-uws/client/webtransport';

const result = upgradeResponse({ id: 1 });
const id: number = result.userData.id;
// @ts-expect-error Plain user data cannot impersonate a branded response.
const fake: typeof result = { __upgradeResponse: true, userData: { id: 1 }, headers: undefined };

const url = 'wss://example.test/ws';
const resolveUrl = () => url;
connect();
const sent: boolean = getCoreConnection().send({ id });
const stopReserved: () => void = onReservedEvent<{ ok: boolean }>('__rpc', event => { const ok: boolean = event.data.ok; });
// @ts-expect-error Other topics need a subscription.
onReservedEvent('room', () => {});
const sender = getSendConnection();
const sentToo: boolean = sender.send({ id });
// @ts-expect-error Requests are a part of their own.
sender.onRequest(() => null);
const managed = withManagedTopics(sender);
managed.onManaged<{ id: number }>('room').subscribe(event => { const id: number | undefined = event?.data.id; });
managed.denials.subscribe(denial => { const topic: string | undefined = denial?.topic; });
// @ts-expect-error The client subscribes no topic here.
managed.on('room');
connect({ path: '/ws', wakeJitterMs: 200 });
// @ts-expect-error The wake window is measured in milliseconds.
connect({ wakeJitterMs: '200ms' });
connect({ retryDenied: [] });
connectCore({ retryDenied: ['INTERNAL_ERROR'] as const });
// @ts-expect-error Permission decisions are final.
connect({ retryDenied: ['FORBIDDEN'] });
// @ts-expect-error The built-in rate-limit policy is not configurable.
connect({ retryDenied: ['RATE_LIMITED'] });
// @ts-expect-error Duplicate entries are invalid.
connect({ retryDenied: ['INTERNAL_ERROR', 'INTERNAL_ERROR'] });
connect({ url, refreshOnUnauthorized: false });
import { createCrdtWireCodec } from 'svelte-adapter-uws/plugins/crdt';
// As the platform declares it, without the types of SvelteKit in this program.
const codec = createCrdtWireCodec();
const enabled: typeof codec = createCrdtWireCodec({ binary: true });
const disabled: null = createCrdtWireCodec({ binary: false });
declare const binary: boolean;
// @ts-expect-error A runtime option may disable the codec.
const uncertain: typeof codec = createCrdtWireCodec({ binary });
const wire: { encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null } = codec;
// @ts-expect-error The platform can send more than strings.
const narrow: typeof codec.encode = (event: string, data: string) => null;
type AppOptions = ConnectOptions & { label: string };
const options = { url, refreshOnUnauthorized: false } satisfies ConnectOptions;
const named: AppOptions = { ...options, label: 'main' };
connect(options);
connectCore(named);
const dynamic: AppOptions = { resolveUrl, refreshOnUnauthorized: true, label: 'dynamic' };
connect(dynamic);
// @ts-expect-error App-specific options still require a provider for refresh.
const invalidApp: AppOptions = { url, refreshOnUnauthorized: true, label: 'invalid' };
connect({ url: undefined, resolveUrl });
const provider: ConnectOptions = {
	resolveUrl: async ({ attempt, signal }) => {
		if (signal.aborted || attempt > 3) return { status: 'terminal' };
		return url;
	},
	refreshOnUnauthorized: true
};
connectCore(provider);
type WithoutAuth<T> = T extends unknown ? Omit<T, 'auth'> : never;
function openWithAuth(options: WithoutAuth<ConnectOptions>) {
	return connect({ ...options, auth: true });
}

type EndpointOf<T extends ConnectOptions> =
	T extends unknown ? Pick<T, 'url' | 'resolveUrl'> : never;
function openEndpoint(endpoint: EndpointOf<ConnectOptions>) {
	return connect(endpoint);
}

type StaticOptions = Extract<ConnectOptions, { resolveUrl?: undefined }>;
class Settings implements StaticOptions {
	url = 'wss://example.test/ws';
}

function configure(url?: string, resolveUrl?: ResolveUrlProvider): ConnectOptions {
	if (resolveUrl && url !== undefined) throw new TypeError('Choose a single endpoint');
	return resolveUrl ? { resolveUrl } : { url };
}
openWithAuth({ url });
openWithAuth({ resolveUrl, refreshOnUnauthorized: true });
openEndpoint({ url });
openEndpoint({ resolveUrl });
connect(configure(undefined, resolveUrl));
connect(new Settings());
const defaults: Partial<StaticOptions> = { path: '/ws' };
connect(defaults);
// @ts-expect-error A wrapper must still choose a single endpoint.
openEndpoint({ url, resolveUrl });
// @ts-expect-error A static wrapper cannot refresh credentials.
openWithAuth({ url, refreshOnUnauthorized: true });
// @ts-expect-error Classes must implement a single branch.
class InvalidSettings implements ConnectOptions { url = 'wss://example.test'; }
const staged: ConnectOptions = {};
// @ts-expect-error This object was initialized as static.
staged.resolveUrl = resolveUrl;
const both = { url, resolveUrl };
// @ts-expect-error Static and per-attempt endpoints are mutually exclusive.
connect(both);
// @ts-expect-error The core connector also takes one endpoint.
connectCore(both);
// @ts-expect-error A refresh needs a provider.
connect({ refreshOnUnauthorized: true });
// @ts-expect-error A static URL cannot refresh an expired credential.
const invalid: ConnectOptions = { url, refreshOnUnauthorized: true };
const https = 'https://example.test/ws';
connectWebTransport({ url: https, wakeJitterMs: 200 });
connectWebTransport({ resolveUrl: ({ signal }) => signal.aborted ? { status: 'terminal' } : https, refreshOnUnauthorized: true });
// @ts-expect-error WebTransport also accepts only one endpoint.
connectWebTransport({ url: https, resolveUrl: () => https });
// @ts-expect-error WebTransport endpoints cannot be just a path.
connectWebTransport({ path: '/ws' });
// @ts-expect-error WebTransport requires an explicit endpoint.
connectWebTransport({});
// @ts-expect-error WebTransport uses the same refresh policy.
connectWebTransport({ url: https, refreshOnUnauthorized: true });
`;
	const options = {
		strict: true, noEmit: true, skipLibCheck: false, exactOptionalPropertyTypes: true,
		module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, types: []
	};
	const host = ts.createCompilerHost(options);
	const read = host.readFile;
	host.readFile = (file) => file.replaceAll('\\', '/') === fixture ? source : read(file);
	const program = ts.createProgram([fixture], options, host);
	expect(ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), host)).toBe('');
}, 60000);
