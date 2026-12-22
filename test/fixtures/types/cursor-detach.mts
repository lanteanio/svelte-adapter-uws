import type { Platform } from 'svelte-adapter-uws';
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';
import type { WebSocket } from 'uWebSockets.js';

declare const socket: WebSocket<unknown>;
declare const platform: Platform;
const cursor = createCursor();
cursor.detach(socket, 'room');
cursor.detach(socket, 'room', platform);
cursor.remove(socket);
cursor.remove(socket, platform, 'room');
declare const msg: any;
cursor.hooks.message(socket, { data: msg, msg, platform });
cursor.hooks.message(socket, { data: { type: 'cursor', topic: 'room' }, platform });
cursor.hooks.message(socket, { data: new Uint8Array(), platform });
// @ts-expect-error A third argument must satisfy the Platform contract.
cursor.detach(socket, 'room', 'invalid');
