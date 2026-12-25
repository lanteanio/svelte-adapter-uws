// Random orders of everything that can join a room or take it away, on one
// connection whose subscribe hook answers late and out of order. Whatever the
// order, at the end a connection that holds a room is on its presence list and has
// the channels the hook opens, and one that does not hold it has none of them.
//
// The server side is the hook for `gated-` topics in hooks.ws.presence-grace.js. It
// joins presence and, in a `-cursors` room, attaches the cursors, before its check
// or after it, and waits for a `gate` message. `standing` lists the calls that wait.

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

const STEPS = [
	'subscribe', 'subscribe', 'subscribe-batch', 'server-subscribe', 'limited',
	'presence-snapshot', 'cursor-snapshot', 'plugin-snapshot',
	'unsubscribe', 'remove', 'remove',
	'answer', 'answer', 'answer', 'answer', 'answer', 'answer'
];

/** The rooms where the connection has too much or too little, and what it has. */
function brokenRooms(rooms) {
	return rooms.filter(({ topic, room, member, tap, cursors }) =>
		member !== room || tap !== room || (room ? topic.includes('-cursors') && !cursors : cursors)
	).map(({ topic, ...has }) => topic + ': ' + Object.keys(has).filter((name) => has[name]).join(' '));
}

let asked = 0;
/**
 * @typedef {{ frames: string[], send(message: unknown): void, waitFor(match: (frame: any) => boolean, ms: number): Promise<{ parsed: any } | null> }} Client
 * @param {Client} client
 * @param {string[]} topics
 */
async function readRooms(client, topics) {
	const id = 'rooms ' + asked++;
	client.send({ type: 'standing', topics, id });
	const frame = await client.waitFor((f) => f?.event === 'standing' && f.data.id === id, 5000);
	if (frame === null) throw new Error('the server did not answer');
	return { ...frame.parsed.data, broken: brokenRooms(frame.parsed.data.rooms) };
}

/** What is wrong in the rooms of earlier orders, once every join that had to wait has come. */
export async function brokenLater(client, topics) {
	await new Promise((resolve) => setTimeout(resolve, 400));
	let now = await readRooms(client, topics);
	// A snapshot request that waited for its turn asks the hook only now. Left without an
	// answer, its call would count for the tests that come after.
	while (now.calls.length > 0) {
		for (const call of now.calls) client.send({ type: 'gate', call: call.id, admit: true });
		now = await readRooms(client, topics);
	}
	return now.broken;
}

/**
 * @param {Client} client
 * @param {number} seed
 * @returns {Promise<{ order: string, topics: string[], waiting: number, broken: string[] }>}
 */
export async function runGatedOrder(client, seed) {
	const next = random(seed);
	client.frames.length = 0;
	// The runs of hooks are followed from the first attach on that can come from one.
	// Every other order begins before that, like the first one of a process.
	const runs = globalThis[Symbol.for('adapter-uws.subscribe-hook-runs')];
	if (runs && seed % 2 === 0) runs.storage = null;
	const topics = ['a', 'b'].map((name) => `gated-order-${seed}-${name}` +
		(next(3) > 0 ? '-cursors' : '') + (next(3) === 0 ? '-loose' : '') + (next(2) === 0 ? '-direct' : ''));
	const order = [topics.map((topic) => topic.replace(/^gated-order-\d+-/, '')).join(' and ') + ':'];
	/** The calls of the hook that were asked for a topic before it was taken away. */
	const removed = new Set();
	const seen = new Map();
	const standing = async () => {
		const now = await readRooms(client, topics);
		for (const call of now.calls) seen.set(call.id, call);
		return now;
	};
	const answer = (calls) => {
		const at = next(calls.length);
		const call = calls[at];
		// A hook that joined and then refuses is only undone when the topic was taken
		// away while it ran. Otherwise it has to clean up itself.
		const kinds = call.check ? ['admit', 'refuse']
			: removed.has(call.id) || removed.has(call.inside) ? ['admit', 'admit', 'refuse', 'fail', 'join-refuse', 'join-throw']
				: call.early || call.inside !== undefined ? ['admit'] : ['admit', 'admit', 'refuse', 'fail'];
		const kind = kinds[next(kinds.length)];
		order.push(`#${call.id - [...seen.keys()][0] + 1}:${kind}`);
		client.send({ type: 'gate', call: call.id, admit: kind !== 'refuse', after: kind === 'fail' ? kind : kind.startsWith('join-') ? kind.slice(5) : undefined });
	};

	let now = await standing();
	for (let i = 8 + next(10); i > 0; i--) {
		const step = STEPS[next(STEPS.length)];
		if (step === 'answer') {
			if (now.calls.length === 0) continue;
			answer(now.calls);
		} else {
			const topic = topics[next(2)];
			const early = next(3) === 0;
			const both = step === 'subscribe-batch' && next(3) > 0;
			order.push(`${step}(${both ? 'a,b' : topic === topics[0] ? 'a' : 'b'}${early ? ',early' : ''})`);
			client.send({ type: 'gate-order', early, limited: step === 'limited' });
			// The message hook and a subscribe do not wait for each other everywhere.
			await standing();
			if (step === 'subscribe-batch') client.send({ type: step, topics: both ? topics : [topic], ref: i });
			else client.send({ type: step === 'limited' ? 'subscribe' : step, topic, ref: i });
			if (step === 'unsubscribe' || step === 'remove') for (const call of seen.values()) if (call.topic === topic) removed.add(call.id);
		}
		now = await standing();
	}
	client.send({ type: 'gate-order' });
	// A join and a snapshot request can wait out their cooldown first.
	for (let i = 0; i < 60 && (now.waiting > 0 || now.broken.length > 0); i++) {
		if (now.calls.length > 0) answer(now.calls);
		else await new Promise((resolve) => setTimeout(resolve, 25));
		now = await standing();
	}
	return { order: order.join(' '), topics, waiting: now.waiting, broken: now.broken };
}
