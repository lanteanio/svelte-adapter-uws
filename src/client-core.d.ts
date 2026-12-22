import type { WSCoreConnection, WSEvent } from './client.js';

export { connectCore, sessionGeneration } from './client.js';
export type { ConnectOptions, WSCoreConnection, WSEvent } from './client.js';

/**
 * The shared connection with default options, opened when there is none yet.
 * It leaves the option code of `connectCore()` out of the bundle. After
 * `close()` it stays closed until `connect()` or `connectCore()`.
 */
export function getCoreConnection(): WSCoreConnection;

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
