// Random orders of everything that can join a room or take it away, on one
// connection whose subscribe hook answers late and out of order. Whatever the
// order, the user is on the presence list and in the presence channel at the end
// exactly when the connection holds the room.
//
// The server side is a hook that joins presence for a `gated-` topic when a
// `gate` message lets the waiting call at place `at` go on. It answers `standing`.

/** Seeded, so a failing order can be run again. */
function random(seed) {
	let a = seed * 7919 + 13;
	return (below) => {
		a = (a + 0x6D2B79F5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % below;
	};
}

const STEPS = ['subscribe', 'subscribe', 'subscribe-batch', 'server-subscribe', 'presence-snapshot', 'unsubscribe', 'remove', 'remove', 'answer', 'answer', 'answer', 'answer'];

/**
 * @param {{ frames: string[], send(message: unknown): void, waitFor(match: (frame: any) => boolean, ms: number): Promise<{ parsed: any } | null> }} client
 * @param {number} seed
 * @returns {Promise<{ order: string, standing: { member: boolean, room: boolean, tap: boolean, waiting: number } }>}
 */
export async function runGatedOrder(client, seed) {
	const next = random(seed);
	const topic = 'gated-order-' + seed;
	client.frames.length = 0;
	const order = [];
	/** The hook calls that wait, oldest first. */
	const waiting = [];
	let asked = 0;
	const standing = async () => {
		const id = seed + '.' + asked++;
		client.send({ type: 'standing', topic, id });
		const frame = await client.waitFor((f) => f?.event === 'standing' && f.data.id === id, 5000);
		if (frame === null) throw new Error('no answer after: ' + order.join(' '));
		return frame.parsed.data;
	};
	const answer = async () => {
		const at = next(waiting.length);
		const [call] = waiting.splice(at, 1);
		// A hook that joined and then refuses is only undone when the user was
		// removed while it ran. Without a removal it has to clean up itself.
		const kinds = call.removed ? ['admit', 'refuse', 'join-refuse', 'join-throw'] : call.early ? ['admit'] : ['admit', 'admit', 'refuse'];
		const kind = kinds[next(kinds.length)];
		order.push(at + ':' + kind);
		client.send({ type: 'gate', at, admit: kind !== 'refuse', after: kind.startsWith('join-') ? kind.slice(5) : undefined });
	};

	for (let i = 6 + next(8); i > 0; i--) {
		const step = STEPS[next(STEPS.length)];
		if (step === 'answer') {
			if (waiting.length > 0) await answer();
			else continue;
		} else {
			const early = next(3) === 0;
			order.push(step + (early ? '(early)' : ''));
			client.send({ type: 'gate-order', early });
			// The message hook and a subscribe do not wait for each other everywhere.
			await standing();
			client.send(step === 'subscribe-batch' ? { type: step, topics: [topic], ref: i } : { type: step, topic, ref: i });
			if (step === 'unsubscribe' || step === 'remove') for (const call of waiting) call.removed = true;
		}
		// Not every request reaches the hook: a topic that is held is not asked again.
		const now = await standing();
		if (now.waiting > waiting.length) waiting.push({ early: now.early, removed: false });
	}
	while (waiting.length > 0) {
		await answer();
		await standing();
	}
	let end = await standing();
	// A snapshot request can wait out its cooldown first.
	for (let i = 0; i < 40 && (end.member !== end.room || end.tap !== end.room || end.waiting > 0); i++) {
		if (end.waiting > 0) client.send({ type: 'gate', at: 0, admit: true });
		await new Promise((resolve) => setTimeout(resolve, 25));
		end = await standing();
	}
	const { member, room, tap, waiting: left } = end;
	return { order: order.join(' '), standing: { member, room, tap, waiting: left } };
}
