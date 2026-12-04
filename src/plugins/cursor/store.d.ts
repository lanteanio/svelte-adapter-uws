import type { CursorStore, CursorStoreOptions } from './client.js';

export type { CursorPosition, CursorStore, CursorStoreOptions, ViewportSource } from './client.js';
export { move, reportViewport } from './client.js';

/** Read live cursor positions without loading the canvas or worker pipeline. */
export function cursor<UserInfo = unknown, Data = unknown>(
	topic: string,
	options?: CursorStoreOptions
): CursorStore<UserInfo, Data>;
