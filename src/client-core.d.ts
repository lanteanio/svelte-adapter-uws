import type { Readable } from 'svelte/store';
import type { WSConnection, WSCoreConnection, WSEvent } from './client.js';

export { connectCore, sessionGeneration } from './client.js';
export type { ConnectOptions, WSCoreConnection, WSEvent } from './client.js';

/**
 * The shared connection with default options, opened when there is none yet.
 * It leaves the option code of `connectCore()` out of the bundle. After
 * `close()` it stays closed until `connect()` or `connectCore()`.
 */
export function getCoreConnection(): WSCoreConnection;

/** What `getSendConnection()` promises: the state of the connection and its send functions. */
export type WSSendConnection = Pick<WSCoreConnection, 'status' | 'failure' | 'revoked' | 'send' | 'sendSerialized' | 'sendQueued' | 'bufferedAmount' | 'close' | 'simulateOffline' | 'resumeOnline'>;

/**
 * `getCoreConnection()` for a framework that knows what its page uses. A
 * bundle that reaches the connection only through this function carries no
 * code for `onRequest()`, `overloads`, `oversized` and what the server says
 * about itself (`maxPayloadLength`, `serverCaps`, `baseEpochMs`). Both return
 * the same object, so a page that needs those calls `getCoreConnection()` too.
 */
export function getSendConnection(): WSSendConnection;

/**
 * Add the topics that the server subscribes itself, with `platform.subscribe()`
 * or for a `__` topic. `onManaged(topic)` is the store of the topic's latest
 * event: it sends no subscribe frame, not after a reconnect either, and tells
 * the server when its last reader has left. `events` has every event, `denials`
 * the latest refusal of a topic. For a topic the page subscribes, use `on()` of
 * the full client, which also adds `on()` to this connection.
 *
 * Returns the connection.
 */
export function withManagedTopics<T extends object>(connection: T): T & {
	onManaged<D = unknown>(topic: string): Readable<WSEvent<D> | null>;
	readonly events: Readable<WSEvent | null>;
	readonly denials: WSConnection['denials'];
};

/**
 * Listen to the JSON events of a reserved topic, one that starts with `__`,
 * which the server sends without a subscription. Opens no connection. The
 * listener stays through reconnects and a later `connect()`, until the
 * returned function removes it.
 *
 * Listeners run in the order they were added, before topic stores see the
 * event. One that throws does not stop the others. Throws a `TypeError` for
 * any other topic.
 */
export function onReservedEvent<T = unknown>(topic: `__${string}`, handler: (event: WSEvent<T>) => void): () => void;
