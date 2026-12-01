// Fixture handler with a truthy non-function `subscribe` export and an echoing
// `resume` hook. Both the subscribe lanes and the standalone resume lane must
// treat any truthy `subscribe` export as authorization in force and fail closed
// rather than serving client-named resume keys as if access were open.

import { trackedSubscribe } from 'svelte-adapter-uws/subscriptions';

export const subscribe = { broken: true };

export function resume(ws, { sessionId, lastSeenSeqs, lastSeenEpochs, platform }) {
	platform.send(ws, 'probe', 'resume-topics', {
		sessionId,
		seqs: { ...lastSeenSeqs },
		epochs: lastSeenEpochs === undefined ? null : { ...lastSeenEpochs }
	});
}

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'track') {
		const ok = trackedSubscribe(ws, msg.topic);
		platform.send(ws, 'probe', 'tracked', { topic: msg.topic, ok });
	}
}
