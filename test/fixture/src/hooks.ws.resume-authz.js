// Fixture handler for the standalone-resume authorization suite, app-hook
// posture.
//
// The app owns the topic decision with its own `subscribe` hook, with
// `authorizeWireSubscribe` unset. The decision is selected by prefix:
//
// - `private:*` is allowed only while the server is making this connection a
//   member of that exact topic (the `join` message below), so a test can hold a
//   topic the hook refuses to everyone, the holder included, from then on;
// - anything else is allowed.
//
// Every call is recorded, so a suite can tell whether the resume frame consulted
// the hook at all. The resume hook echoes exactly what it was handed: asserting
// the absence of replay traffic would pass against a server with no resume hook.

const CALLS = '__resumeAuthzCalls';
const MEMBER = '__resumeAuthzMember';

export function subscribe(ws, topic) {
	const ud = ws.getUserData();
	(ud[CALLS] || (ud[CALLS] = [])).push(topic);
	if (topic.startsWith('private:')) return ud[MEMBER] === topic ? undefined : false;
	return undefined;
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
}
