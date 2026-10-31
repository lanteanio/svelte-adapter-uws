// A WebSocket handler named through a SvelteKit alias. It reports which
// aliased handler and metrics module the build bundled.
export function open(ws) {
	ws.send(JSON.stringify({ type: 'alias-handler', handler: 'wild', metrics: globalThis.__uwsAliasMetrics ?? null }));
}
