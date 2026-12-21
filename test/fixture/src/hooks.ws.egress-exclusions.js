// Publishes that exclude a live, a closing and a closed socket under a ceiling of
// five deliveries per topic. test/egress-exclusions-real.test.js runs the same
// hooks on every server and expects exactly five frames on each topic.

const plain = { capability: 'egress-exclusion-test', schemaVersion: 1, encode: () => null };
const stateful = { ...plain, state: {} };

/** Each batch lane: its codec, and whether the call or every entry names the excluded socket. */
const batches = {
	batch: [plain, 'call'],
	'batch-entry': [plain, 'entry'],
	stateful: [stateful, 'call'],
	'stateful-entry': [stateful, 'entry']
};
const lanes = ['wire', 'game', ...Object.keys(batches)];
const exclusions = ['live', 'closing', 'closing-last', 'closed', 'closed-last'];

export const TOPICS = [
	...exclusions.flatMap((group) => lanes.map((lane) => group + '.' + lane)),
	...['atomic-live', 'atomic-closing'].flatMap((group) => Object.keys(batches).map((lane) => group + '.' + lane))
];

function publishBatch(platform, topic, excludeWs, count) {
	const [wire, by] = batches[topic.split('.')[1]];
	const entries = Array.from({ length: count }, () => (by === 'entry' ? { data: 0, excludeWs } : { data: 0 }));
	platform.publishWireBatch(topic, 'tick', entries, wire, by === 'call' ? { excludeWs } : undefined);
}

function publishGroup(platform, group, excludeWs) {
	for (const topic of TOPICS) {
		if (!topic.startsWith(group + '.')) continue;
		const lane = topic.split('.')[1];
		if (group.startsWith('atomic')) {
			// Six do not fit and must leave the window untouched for the five that do.
			publishBatch(platform, topic, excludeWs, 6);
			publishBatch(platform, topic, excludeWs, 5);
			continue;
		}
		for (let i = 0; i < 10; i++) {
			if (lane === 'wire') platform.publishWire(topic, 'tick', 0, plain, { excludeWs });
			else if (lane === 'game') platform.publishGame(excludeWs, topic, 'tick', 0, i);
			else publishBatch(platform, topic, excludeWs, 1);
		}
	}
}

export function createHooks() {
	let sender = null;
	let reader = null;

	// The sender was the only member, so its excluded publishes reached nobody and
	// the reader that joins afterwards has the whole window.
	async function joinAndPublish(platform, group) {
		for (const lane of lanes) {
			await platform.subscribe(reader, group + '.' + lane);
			for (let i = 0; i < 20; i++) platform.publish(group + '.' + lane, 'tick', 0);
		}
	}

	return {
		async open(ws, { platform }) {
			if (!sender) sender = ws;
			else reader = ws;
			for (const topic of TOPICS) {
				if (ws === sender || !topic.includes('-last.')) await platform.subscribe(ws, topic);
			}
			if (reader) {
				publishGroup(platform, 'live', sender);
				publishGroup(platform, 'atomic-live', sender);
			}
			ws.send(JSON.stringify({ ready: true }));
		},
		async close(ws, { platform }) {
			if (ws !== sender) return;
			publishGroup(platform, 'closing', ws);
			publishGroup(platform, 'closing-last', ws);
			publishGroup(platform, 'atomic-closing', ws);
			await joinAndPublish(platform, 'closing-last');
			// The hook has yielded, so the server is done with this socket.
			publishGroup(platform, 'closed', ws);
			publishGroup(platform, 'closed-last', ws);
			await joinAndPublish(platform, 'closed-last');
			setImmediate(() => reader.send(JSON.stringify({ finished: true })));
		}
	};
}

export const { open, close } = createHooks();
