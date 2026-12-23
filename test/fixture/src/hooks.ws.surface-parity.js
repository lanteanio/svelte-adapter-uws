// The same hooks for the built server, createTestServer and the dev server.
// An app message { cmd, ... } is answered with { cmd, result }. A connection
// is named by the `name` query of its URL.

/** What the close hook saw, and the closed socket, by connection name. */
const closed = new Map();

const failure = (call) => { try { call(); return null; } catch { return 'throws'; } };

const commands = {
	join: (ws, { topic }) => ws.subscribe(topic),
	publish: (ws, { topic }) => ws.publish(topic, JSON.stringify({ cmd: 'published', result: topic })),
	leave: (ws, { topic }) => [ws.unsubscribe(topic), ws.unsubscribe(topic)],
	answer: (ws, { topic }, platform) => {
		platform.publish(topic, 'answer', 1);
		return [ws.isSubscribed(topic), platform.subscribers(topic)];
	},
	fail: async () => { await null; throw new Error('failed on purpose'); },
	user: (ws) => {
		const { traceContext, remoteAddress } = ws.getUserData();
		return { traceContext: traceContext === undefined ? 'undefined' : traceContext, remoteAddress };
	},
	cork: (ws) => ws.cork(() => {}) === ws,
	end: (ws) => { ws.end(); },
	closed: (_ws, { name }) => closed.get(name)?.seen ?? null,
	raw: (_ws, { name }) => {
		const { ws } = closed.get(name);
		return {
			unsubscribe: failure(() => ws.unsubscribe('room')),
			isSubscribed: failure(() => ws.isSubscribed('room')),
			getTopics: failure(() => ws.getTopics()),
			cork: failure(() => ws.cork(() => {})),
			publish: failure(() => ws.publish('room', 'x')),
			getRemoteAddress: failure(() => ws.getRemoteAddress()),
			getRemoteAddressAsText: failure(() => ws.getRemoteAddressAsText()),
			getUserData: failure(() => ws.getUserData())
		};
	},
	revoke: (_ws, { name }, platform) => platform.unsubscribe(closed.get(name).ws, 'room')
};

export function upgrade({ url, traceContext }) {
	return { name: new URLSearchParams(url.split('?')[1]).get('name'), traceContext, remoteAddress: undefined };
}

/** The subscription hooks that ran, by connection name. */
const log = new Map();
const note = (ws, line) => {
	const { name } = ws.getUserData();
	log.set(name, [...(log.get(name) ?? []), line]);
};

export function authenticate() { throw new Error('authentication failed on purpose'); }

export function subscribe(ws, topic) { note(ws, 'subscribe ' + topic); }

export function unsubscribe(ws, topic) { note(ws, 'unsubscribe ' + topic); }

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	note(ws, msg.cmd);
	const result = commands[msg.cmd](ws, msg, platform);
	if (msg.cmd === 'fail') return result;
	if (msg.cmd !== 'end') ws.send(JSON.stringify({ cmd: msg.cmd, result }));
}

export function close(ws, { code, platform, subscriptions }) {
	const visited = [];
	platform.forEachSubscriber('room', (_ws, userData) => visited.push(userData.name));
	closed.set(ws.getUserData().name, {
		ws, seen: { code, count: platform.subscribers('room'), visited: visited.sort(), topics: [...subscriptions], log: log.get(ws.getUserData().name) ?? [] }
	});
}
