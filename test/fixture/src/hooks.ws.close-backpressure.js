const targets = new Map();
const closedInfo = new Map();
const endedAtById = new Map();
const hookCalls = new Map();
const pumping = new Set();
const filler = new Uint8Array(32768).fill(0xab);

/**
 * Push binary frames until uWS actively drops a send (return code 2) with
 * `ws.getBufferedAmount()` at or above the configured `maxBackpressure`
 * (65536 bytes), empirically proving the native socket is over its backpressure
 * ceiling and would drop an unguarded `ws.end(code, reason)`.
 * @param {any} ws
 */
function saturateSocket(ws) {
	for (let i = 0; i < 32768; i++) {
		const res = ws.send(filler, true, false);
		if (res === 2 && ws.getBufferedAmount() >= 65536) {
			return { bufferedBeforeEnd: ws.getBufferedAmount(), probeSendBeforeEnd: res };
		}
	}
	throw new Error('native socket never reached dropped backpressure threshold');
}

/**
 * Pump frames across `drain` events until BOTH the client's OS kernel TCP
 * receive window (`ZeroWindow`) and the server's send + uWS buffers are
 * genuinely saturated (zero drain progress for 120 ms while `buffered >= 65536`
 * and `ws.send()` returns 2).
 * @param {any} ws
 */
async function saturateUntilZeroWindow(ws) {
	pumping.add(ws);
	try {
		saturateSocket(ws);
		const deadline = Date.now() + 10000;
		let stableCount = 0;
		while (Date.now() < deadline) {
			const before = ws.getBufferedAmount();
			await new Promise((r) => setTimeout(r, 40));
			if (!pumping.has(ws)) throw new Error('socket closed during ZeroWindow saturation');
			const after = ws.getBufferedAmount();
			if (after >= 65536 && after === before) {
				if (++stableCount >= 3) {
					const probe = ws.send(filler, true, false);
					if (probe === 2) {
						return { bufferedBeforeEnd: ws.getBufferedAmount(), probeSendBeforeEnd: probe };
					}
					stableCount = 0;
				}
			} else {
				stableCount = 0;
				saturateSocket(ws);
			}
		}
		throw new Error('native socket never reached TCP ZeroWindow stall');
	} finally {
		pumping.delete(ws);
	}
}

function recordHook(ws, hook) {
	const id = ws.getUserData()?.bpId;
	if (!id) return;
	const calls = hookCalls.get(id) ?? [];
	calls.push(hook);
	hookCalls.set(id, calls);
}

export function open(ws) {
	recordHook(ws, 'open');
}

export function drain(ws) {
	if (!pumping.has(ws)) return;
	for (let i = 0; i < 1024; i++) {
		const res = ws.send(filler, true, false);
		if (res === 2 || ws.getBufferedAmount() >= 65536) break;
	}
}

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	const reply = (event, payload = {}) => platform.send(ws, 'bp-observer', event, { ...payload, nonce: msg.nonce });
	if (msg.type === 'join') {
		ws.getUserData().bpId = msg.id;
		targets.set(msg.id, ws);
		closedInfo.delete(msg.id);
		endedAtById.delete(msg.id);
		await platform.subscribe(ws, 'bp:' + msg.id);
		reply('joined', { id: msg.id });
	} else if (msg.type === 'saturate-and-close') {
		const target = targets.get(msg.id);
		if (!target) {
			reply('error', { message: 'missing target' });
			return;
		}
		const { bufferedBeforeEnd, probeSendBeforeEnd } = msg.stalled === true
			? await saturateUntilZeroWindow(target)
			: saturateSocket(target);
		endedAtById.set(msg.id, Date.now());
		if (msg.reason === undefined) target.end(msg.code);
		else target.end(msg.code, msg.reason);
		// Immediately probe post-end behavior: direct sends must be refused (2)
		// and topic fan-out must not queue onto the closing socket.
		const sendAfterEnd = target.send(JSON.stringify({ topic: 'bp:' + msg.id, event: 'after-end', data: null }), false, false);
		const subscribeAfterEnd = target.subscribe('bp:extra:' + msg.id);
		for (let i = 0; i < (msg.publishes ?? 1); i++) platform.publish('bp:' + msg.id, 'post-close-publish', { dropped: true });
		let visited = 0;
		platform.forEachSubscriber('bp:' + msg.id, () => { visited++; });
		reply('closing', {
			id: msg.id,
			bufferedBeforeEnd,
			probeSendBeforeEnd,
			visited,
			sendAfterEnd,
			subscribeAfterEnd,
			liveConnections: platform.connections
		});
	} else if (msg.type === 'status') {
		reply('status', {
			id: msg.id,
			liveConnections: platform.connections,
			closed: closedInfo.get(msg.id) ?? null,
			hooks: hookCalls.get(msg.id) ?? []
		});
	}
}

export function close(ws, ctx) {
	recordHook(ws, 'close');
	pumping.delete(ws);
	const id = ws.getUserData()?.bpId;
	if (!id) return;
	targets.delete(id);
	const endedAt = endedAtById.get(id);
	endedAtById.delete(id);
	closedInfo.set(id, {
		code: ctx.code,
		reason: Buffer.from(ctx.message).toString('utf8'),
		subscriptions: [...ctx.subscriptions],
		elapsedMs: endedAt === undefined ? null : Date.now() - endedAt
	});
}
