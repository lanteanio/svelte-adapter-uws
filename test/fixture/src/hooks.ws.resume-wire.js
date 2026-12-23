// A resume hook that can be held open and a stateless codec that fails on
// demand, so a test can publishWire while a client's resume cutover is in
// flight and see what that client is handed for a value the codec refused.
export const RESUME_WIRE_CAPABILITY = 'resume.wire:1';

const codec = {
	capability: RESUME_WIRE_CAPABILITY,
	schemaVersion: 1,
	encode(_event, data) {
		if (data.bad) throw new Error('cannot encode');
		return new Uint8Array([data.marker]);
	}
};

/** Open holds, the newest last. */
const holds = [];

export async function resume(ws, { platform }) {
	const latch = holds.at(-1);
	if (latch === undefined) return;
	latch.peers.push(ws);
	platform.send(ws, 'probe', 'resume-entered', {});
	if (await latch.promise) throw new Error('fixture resume backend unavailable');
}

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'hold-resume') {
		let release;
		const promise = new Promise((resolve) => { release = resolve; });
		holds.push({ promise, release, peers: [] });
		platform.send(ws, 'probe', 'held', { nonce: msg.nonce });
	} else if (msg.type === 'release-resume') {
		const latch = msg.oldest ? holds.shift() : holds.pop();
		latch?.release(msg.fail === true);
		platform.send(ws, 'probe', 'released', { nonce: msg.nonce });
	} else if (msg.type === 'publish-excluded') {
		const [first, second] = holds.at(-1).peers;
		platform.publishWire(msg.topic, 'update', { marker: 1 }, codec, { excludeWs: first });
		platform.publishWire(msg.topic, 'update', { marker: 2 }, codec, { seq: false, excludeWs: second });
		for (const [i, wire] of [codec, { ...codec, state: { onAttach: () => ({}) } }].entries()) {
			const n = i * 10;
			platform.publishWireBatch(msg.topic, 'update', [
				{ data: { marker: n + 3 } },
				{ data: { marker: n + 4 }, excludeWs: second },
				{ data: { marker: n + 5 }, excludeWs: null, seq: false }
			], wire, { excludeWs: first });
		}
		platform.publishWire(msg.topic, 'update', { marker: 20 }, codec);
		platform.send(ws, 'probe', 'published', { nonce: msg.nonce });
	} else if (msg.type === 'server-subscribe') {
		for (const topic of msg.topics) await platform.subscribe(holds.at(-1).peers[0], topic);
		platform.send(ws, 'probe', 'server-subscribed', { nonce: msg.nonce });
	} else if (msg.type === 'direct-subscribe') {
		for (const topic of msg.topics) ws.subscribe(topic);
		platform.send(ws, 'probe', 'direct-subscribed', { nonce: msg.nonce });
	} else if (msg.type === 'publish') {
		for (const topic of msg.topics) platform.publish(topic, 'update', { marker: msg.marker });
		platform.send(ws, 'probe', 'published', { nonce: msg.nonce });
	} else if (msg.type === 'wire-publish') {
		let threw = false;
		try { platform.publishWire(msg.topic, 'update', { marker: msg.marker, bad: msg.bad === true }, codec); }
		catch { threw = true; }
		platform.send(ws, 'probe', 'wire-published', { nonce: msg.nonce, threw });
	}
}
