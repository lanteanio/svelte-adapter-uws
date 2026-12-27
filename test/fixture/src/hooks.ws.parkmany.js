// Fixture handler for the pending-cap variant.
//
// `subscribeBatch` PARKS EVERY invocation until the client releases them all.
// hooks.ws.park.js deliberately refuses a second outstanding park - its
// suites need a clobbered park to fail loudly - but proving the runtime
// refuses an attempt PAST the pending-attempt budget requires filling that
// budget first, and the budget is many whole batch frames deep. Each frame
// parks its own hook invocation here, so the count of parked probes is the
// count of frames that genuinely reached authorization.
//
// The hook denies nothing (an empty map means allow), so a parked batch
// lands in full once released; the only refusals a client can see are the
// runtime's own, which is exactly what the suite asserts.

//
// The topics named in RUNS do not park. They answer at once, `loop:*` by asking
// the platform about themselves, and the hook counts its runs for them. The hook
// for `now:<call>:<depth>` asks in the turn it is called in and does not wait,
// <depth> functions further down on the stack.

const PARKS = '__parkedResolvers';
const RUNS = new Set(['plain', 'plain:2', 'other', 'other:meta', 'loop:check', 'loop:subscribe', 'loose:check', 'loose:check:2', 'twice:check', 'twice:subscribe', 'parent', 'parent/child']);
let runs = 0;

const deep = (depth, ask) => depth > 0 ? deep(depth - 1, ask) : ask();

async function decide(ws, topic, platform) {
	// A loop without an end would never let the suite time out.
	if (++runs > 40960) return new Promise(() => {});
	if (topic.startsWith('now:')) {
		const [, call, depth] = topic.split(':');
		deep(Number(depth), () => { platform[call](ws, topic); });
		return {};
	}
	// As a rule that reads a database does.
	await null;
	if (topic === 'loose:check') { platform.checkSubscribe(ws, topic); return {}; }
	if (topic === 'loop:check') return { [topic]: await platform.checkSubscribe(ws, topic) ?? undefined };
	if (topic.startsWith('twice:')) {
		const ask = topic === 'twice:check' ? 'checkSubscribe' : 'subscribe';
		const first = await platform[ask](ws, topic), second = await platform[ask](ws, topic);
		return { [topic]: first ?? second ?? undefined };
	}
	if (topic.startsWith('parent')) return { [topic]: await platform.checkSubscribe(ws, topic.split('/')[0]) ?? undefined };
	if (topic === 'loop:subscribe') await platform.subscribe(ws, topic);
	if (topic === 'other') await platform.subscribe(ws, 'other:meta');
	return {};
}

export function subscribeBatch(ws, topics, { platform }) {
	if (RUNS.has(topics[0]) || topics[0].startsWith('now:')) return decide(ws, topics[0], platform);
	const ud = ws.getUserData();
	return new Promise((resolve) => {
		if (!ud[PARKS]) ud[PARKS] = [];
		ud[PARKS].push(() => resolve({}));
		// Announce the park with its ordinal, so the driver can count which
		// attempts reached the hook without guessing at delays.
		platform.send(ws, 'probe', 'parked', { ordinal: ud[PARKS].length, topics: topics.length });
	});
}

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'runs') {
		platform.send(ws, 'probe', 'runs', runs);
		runs = 0;
	}
	if (msg.type === 'release') {
		const ud = ws.getUserData();
		const parked = ud[PARKS] ?? [];
		ud[PARKS] = [];
		for (const release of parked) release();
		platform.send(ws, 'probe', 'released', { count: parked.length, nonce: msg.nonce ?? null });
	}
}
