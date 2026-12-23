// Fixture handler for the back/forward cache suite against the built runtime.
//
// A page that enters the cache closes its socket and, when it is restored,
// resubscribes with the offsets it last saw. Two things have to be real for
// what happens next to be observable end to end:
//
//  1. A `resume` hook that gap-fills from a replay buffer, so the events
//     published while the page was cached reach it after the restore.
//  2. The server-side close code, which only the close hook sees. It is
//     recorded here and read back over a second connection.
//
// Publishing goes through the same buffer (`cache-publish`), so the wire
// sequence and the replay sequence are one space.

import { createReplay } from 'svelte-adapter-uws/plugins/replay';

const replay = createReplay({ size: 100 });
const closeCodes = [];

export function subscribe() {}

export function resume(ws, { lastSeenSeqs, lastSeenEpochs, platform }) {
	for (const [topic, since] of Object.entries(lastSeenSeqs || {})) {
		replay.replay(ws, topic, since, platform, undefined, lastSeenEpochs?.[topic]);
	}
}

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'cache-read') {
		let readEpoch;
		if (msg.method === 'since') { replay.since(msg.topic, 0); readEpoch = replay.currentEpoch(msg.topic); }
		if (msg.method === 'read') readEpoch = replay.read(msg.topic, 0).epoch;
		if (msg.method === 'currentEpoch') readEpoch = replay.currentEpoch(msg.topic);
		if (msg.method === 'cachedEpoch') readEpoch = replay.cachedEpoch(msg.topic);
		platform.send(ws, 'probe', 'cursor', { seq: replay.seq(msg.topic), epoch: platform.topicEpoch(msg.topic), readEpoch });
		return;
	}
	if (msg.type === 'cache-clear') {
		replay.clearTopic(msg.topic);
		platform.send(ws, 'probe', 'cleared', { epoch: replay.currentEpoch(msg.topic) });
		return;
	}
	if (msg.type === 'cache-publish') {
		replay.publish(platform, msg.topic, 'update', msg.data);
		platform.send(ws, 'probe', 'published', { data: msg.data, subscribers: platform.subscribers(msg.topic) });
		return;
	}
	if (msg.type === 'cache-drop') {
		platform.forEachSubscriber(msg.topic, (other) => other.close());
		// Published before any of them can be back.
		for (const data of msg.missed) replay.publish(platform, msg.topic, 'update', data);
		platform.send(ws, 'probe', 'dropped', null);
		return;
	}
	if (msg.type === 'cache-state') {
		platform.send(ws, 'probe', 'state', { closeCodes: closeCodes.slice(), subscribers: platform.subscribers(msg.topic) });
	}
}

export function close(_ws, { code }) {
	closeCodes.push(code);
}
