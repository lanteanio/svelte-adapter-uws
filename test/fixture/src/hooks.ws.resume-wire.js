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

let hold = null;

export async function resume(ws, { platform }) {
	if (hold === null) return;
	const latch = hold;
	platform.send(ws, 'probe', 'resume-entered', {});
	if (await latch.promise) throw new Error('fixture resume backend unavailable');
}

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'hold-resume') {
		let release;
		const promise = new Promise((resolve) => { release = resolve; });
		hold = { promise, release };
		platform.send(ws, 'probe', 'held', { nonce: msg.nonce });
	} else if (msg.type === 'release-resume') {
		const latch = hold;
		hold = null;
		latch?.release(msg.fail === true);
		platform.send(ws, 'probe', 'released', { nonce: msg.nonce });
	} else if (msg.type === 'wire-publish') {
		let threw = false;
		try { platform.publishWire(msg.topic, 'update', { marker: msg.marker, bad: msg.bad === true }, codec); }
		catch { threw = true; }
		platform.send(ws, 'probe', 'wire-published', { nonce: msg.nonce, threw });
	}
}
