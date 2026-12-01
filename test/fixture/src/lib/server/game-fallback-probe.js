const checks = new WeakMap();

export function installGameFallbackPolicy(platform) {
	platform.authorizeDelivery((peer, frame) => checks.get(peer)?.(frame) ?? true);
}

// Drive normal room events while one socket returns a scripted uWS send
// status. The other subscriber uses the unmodified native send throughout.
export async function gameFallbackProbe(ws, platform, { topic, mode }) {
	const original = ws.send;
	let attempts = 0;
	let held = false;
	let allow;
	const decision = new Promise(resolve => { allow = resolve; });
	const usePolicy = mode === 'held-refusal' || mode === 'held-success';
	try {
		if (usePolicy) {
			checks.set(ws, frame => {
				if (frame.topic === topic && frame.binary && !held) {
					held = true;
					return decision;
				}
				return true;
			});
		}
		ws.send = function (payload, binary, compress) {
			const matches = mode === 'announce' ? !binary && String(payload).startsWith('{"type":"wire-id"') : binary;
			if (matches && attempts++ === 0) {
				if (mode === 'queued') { original.call(this, payload, binary, compress); return 0; }
				if (mode !== 'held-success') return 2;
			}
			return original.call(this, payload, binary, compress);
		};
		platform.publishGame(null, topic, 'move', 1);
		allow(true);
		if (usePolicy) await new Promise(resolve => setImmediate(resolve));
		platform.publishGame(null, topic, 'move', 2);
		platform.publishGame(null, topic + '-other', 'move', 3);
		platform.send(ws, 'control', 'probe-finished', { topic, held, attempts });
	} finally {
		allow(true);
		ws.send = original;
		if (usePolicy) checks.delete(ws);
	}
}
