/** The built server invokes listeners after the request drain. */
export type ShutdownListener = (reason: string, context: {
	/** Same shutdown reason as the first argument. */
	reason: string;
	/** Aborted when the shared budget expires, or null without a time limit. */
	signal: AbortSignal | null;
	/** Unix time in milliseconds, or null when SHUTDOWN_TIMEOUT is zero. */
	deadline: number | null;
}) => void | Promise<void>;

/** Register server cleanup and return a function that removes this registration. */
export declare function onShutdown(listener: ShutdownListener): () => void;
