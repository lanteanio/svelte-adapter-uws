// Fixture handler for the standalone-resume authorization suite, app-hook
// posture.
//
// The app owns the topic decision with its own `subscribe` hook, with
// `authorizeWireSubscribe` unset. The decision is selected by prefix:
//
// - `private:*` is allowed only while the server is making this connection a
//   member of that exact topic (the `join` message below), so a test can hold a
//   topic the hook refuses to everyone, the holder included, from then on;
// - `gate:*` is refused until the connection sends `allow` for that topic, so a
//   test can have one subscribe refused and the next one allowed;
// - `slow:*` is answered `RATE_LIMITED` the same way, as an app throttling;
// - `park:*` waits in the hook until the connection sends `release`, so a test
//   can fill the connection's in-flight subscribe budget;
// - anything else is allowed.
//
// Every call is recorded, so a suite can tell whether the resume frame consulted
// the hook at all. The resume hook echoes exactly what it was handed: asserting
// the absence of replay traffic would pass against a server with no resume hook.

const CALLS = '__resumeAuthzCalls';
const MEMBER = '__resumeAuthzMember';
const ALLOWED = '__resumeAuthzAllowed';
const PARKED = '__resumeAuthzParked';
const BOARD_TOPICS = '__resumeAuthzBoardTopics';
const SUBSCRIPTIONS_SLOT = Symbol.for('adapter-uws.ws.subscriptions');
const realSetSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get;

export function subscribe(ws, topic, { wireTopic }) {
	const ud = ws.getUserData();
	(ud[CALLS] || (ud[CALLS] = [])).push(topic);
	if (topic.startsWith('board:')) (ud[BOARD_TOPICS] ??= new Map()).set(wireTopic, topic);
	if (topic.startsWith('private:')) return ud[MEMBER] === topic ? undefined : false;
	if (topic.startsWith('gate:')) return ud[ALLOWED]?.has(topic) ? undefined : false;
	if (topic.startsWith('slow:')) return ud[ALLOWED]?.has(topic) ? undefined : 'RATE_LIMITED';
	if (topic.startsWith('park:')) return ud[ALLOWED]?.has(topic) ? undefined : new Promise((resolve) => { (ud[PARKED] || (ud[PARKED] = [])).push(resolve); });
	return undefined;
}

export function unsubscribe(ws, topic, { platform }) {
	const topics = ws.getUserData()[BOARD_TOPICS];
	if (!topics?.has(topic)) return;
	platform.send(ws, 'probe', 'released-board', { wire: topic, logical: topics.get(topic) });
	topics.delete(topic);
}

// Resume hook calls per session id, kept by the module so a suite can ask from
// another connection after the one that resumed was closed.
const resumeCalls = new Map();

export function resume(ws, { sessionId, lastSeenSeqs, lastSeenEpochs, platform }) {
	resumeCalls.set(sessionId, (resumeCalls.get(sessionId) ?? 0) + 1);
	platform.send(ws, 'probe', 'resume-topics', {
		sessionId,
		seqs: { ...lastSeenSeqs },
		epochs: lastSeenEpochs === undefined ? null : { ...lastSeenEpochs }
	});
}

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	const ud = ws.getUserData();

	// Server-side membership: the hook allows the topic for this one call, and
	// refuses it again afterwards, membership notwithstanding.
	if (msg.type === 'join') {
		ud[MEMBER] = msg.topic;
		let denial;
		try { denial = await platform.subscribe(ws, msg.topic); } finally { ud[MEMBER] = undefined; }
		platform.send(ws, 'probe', 'joined', { topic: msg.topic, denial: denial ?? null });
	}

	// Let the hook allow one `gate:*` topic for this connection from now on.
	if (msg.type === 'allow') {
		(ud[ALLOWED] || (ud[ALLOWED] = new Set())).add(msg.topic);
		platform.send(ws, 'probe', 'allowed', { topic: msg.topic });
	}

	// How many subscribes wait in the hook, and letting them all through.
	if (msg.type === 'parked') {
		platform.send(ws, 'probe', 'parked', { nonce: msg.nonce, count: ud[PARKED]?.length ?? 0 });
	}
	if (msg.type === 'release') {
		for (const resolve of (ud[PARKED] || []).splice(0)) resolve(undefined);
		platform.send(ws, 'probe', 'released', { nonce: msg.nonce });
	}

	// How many connections hold the topic, so a suite can tell when a subscribe
	// that carries no ref has landed.
	if (msg.type === 'count') {
		platform.send(ws, 'probe', 'count', { nonce: msg.nonce, count: platform.subscribers(msg.topic) });
	}

	// How many times the resume hook ran for session ids with this prefix.
	if (msg.type === 'resume-count') {
		let count = 0;
		for (const [sessionId, n] of resumeCalls) if (sessionId.startsWith(msg.prefix)) count += n;
		platform.send(ws, 'probe', 'resume-count', { prefix: msg.prefix, count });
	}

	// What the app's hook was asked since the last probe, then forget it.
	if (msg.type === 'calls') {
		platform.send(ws, 'probe', 'calls', { nonce: msg.nonce, topics: (ud[CALLS] || []).splice(0) });
	}

	// Shift the connection's live subscription count up by a fixed floor so a
	// suite can drive the landed-subscription cap (65536) and genuinely free a
	// slot with a real client `unsubscribe` frame without allocating 65535 topics.
	if (msg.type === 'cap-floor') {
		const subs = ud[SUBSCRIPTIONS_SLOT];
		if (!(subs instanceof Set)) throw new Error('cap-floor requires subscription Set');
		if (msg.floor === null) {
			delete subs.size;
		} else {
			const floor = msg.floor;
			Object.defineProperty(subs, 'size', {
				configurable: true,
				get() { return floor + realSetSize.call(this); }
			});
		}
		platform.send(ws, 'probe', 'cap-floor', { nonce: msg.nonce, size: subs.size });
	}
}
