const FRAME = Buffer.alloc(65536, 1);
const waiting = new Map();
const closed = new WeakSet();
let drainedAfterClose = 0;

function sendWaiting(ws) {
	while (waiting.get(ws) > 0 && ws.getBufferedAmount() < FRAME.length) {
		waiting.set(ws, waiting.get(ws) - 1);
		if (ws.send(FRAME, true, false) !== 1) return;
	}
}

export function message(ws, { msg, platform }) {
	if (msg.type === 'frames') {
		waiting.set(ws, 300);
		sendWaiting(ws);
	}
	if (msg.type === 'values' || msg.type === 'close-while-sending') {
		for (let i = 0; i < 60; i++) {
			platform.sendCoalesced(ws, { key: 'value-' + i, topic: 'state', event: 'value', data: { i, text: 'x'.repeat(200_000) } });
		}
	}
	if (msg.type === 'close-while-sending') {
		waiting.set(ws, 0);
		platform.sendCoalesced(ws, { key: 'last', topic: 'state', event: 'value', data: { toJSON() { ws.close(); return null; } } });
	}
	if (msg.type === 'status') platform.send(ws, 'state', 'status', { drainedAfterClose });
}

export function drain(ws) {
	if (closed.has(ws)) drainedAfterClose++;
	if (waiting.has(ws)) sendWaiting(ws);
}

export function close(ws) {
	closed.add(ws);
	waiting.delete(ws);
}
