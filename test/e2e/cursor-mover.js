import { on, once } from 'node:events';
import WebSocket from 'ws';

// Cursor moves only count after the server has admitted the socket. Wait for
// the topic's actual snapshot, since the connection also sends a welcome.
export async function mover(baseURL, topic) {
	const ws = new WebSocket(baseURL.replace(/^http/, 'ws') + '/ws');
	await once(ws, 'open');
	try {
		const replies = on(ws, 'message', { close: ['close'], signal: AbortSignal.timeout(5000) });
		ws.send(JSON.stringify({ type: 'cursor-snapshot', topic }));
		for await (const [raw, binary] of replies) {
			if (binary) continue;
			const frame = JSON.parse(raw.toString());
			if (frame.topic === `__cursor:${topic}` && frame.event === 'catalog') {
				return {
					ws,
					move: (x, y) => ws.send(JSON.stringify({ type: 'cursor', topic, data: { x, y } }))
				};
			}
		}
		throw new Error(`Socket closed before the cursor snapshot for ${topic}`);
	} catch (error) {
		ws.terminate();
		throw error;
	}
}
