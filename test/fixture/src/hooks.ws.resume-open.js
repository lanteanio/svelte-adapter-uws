// Fixture handler for the standalone-resume authorization suite, open posture:
// no subscribe hook and `authorizeWireSubscribe` unset, so any valid topic may be
// subscribed and resumed. Importing the groups plugin registers its `__group:`
// namespace, which a resume serves only to a connection already in the group.
// The resume hook echoes exactly what it was handed.

import { createGroup } from 'svelte-adapter-uws/plugins/groups';

const lobby = createGroup('lobby');

export function resume(ws, { sessionId, lastSeenSeqs, lastSeenEpochs, platform }) {
	platform.send(ws, 'probe', 'resume-topics', {
		sessionId,
		seqs: { ...lastSeenSeqs },
		epochs: lastSeenEpochs === undefined ? null : { ...lastSeenEpochs }
	});
}

export const close = lobby.hooks.close;

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'group-join') {
		platform.send(ws, 'probe', 'group-joined', { ok: lobby.join(ws, platform) });
	}
}
