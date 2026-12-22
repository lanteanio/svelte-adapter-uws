// Groups, joined the three ways an app joins one: by the group topic's own
// subscribe frame, on open, and in the hook of an ordinary topic. Every topic the
// hooks do not know is refused, group topics once `gate` lets them. The suite reads the groups from globalThis: it
// runs in the server's process, but not on the server's copy of this module.
import { createGroup } from 'svelte-adapter-uws/plugins/groups';
import { trackedSubscribe } from 'svelte-adapter-uws/subscriptions';

// A group of another package, whose join passes no platform on.
const foreign = name => ({
	join: ws => trackedSubscribe(ws, '__group:' + name),
	publish: (platform, event, data) => platform.publish('__group:' + name, event, data)
});

const state = globalThis.__groupClientFixture = {
	asked: createGroup('asked', { onJoin: () => state.admit }),
	opened: createGroup('opened'),
	room: createGroup('room'),
	single: createGroup('single', { maxMembers: 1, onJoin: () => state.admit, onLeave: () => { state.left++; } }),
	held: foreign('held'), bare: foreign('bare'),
	admit: true, gate: null, waiting: 0, delegate: false, role: 'member', queue: null, left: 0, calls: [], sockets: [], platform: null
};

export function open(ws, { platform }) {
	state.platform = platform;
	state.sockets.push(ws);
	state.opened.join(ws, platform);
	state.held.join(ws);
}

export async function subscribe(ws, topic, context) {
	await null;
	if (topic === 'room') return state.room.join(ws, context.platform, state.role);
	if (!topic.startsWith('__group:')) return false;
	state.waiting++;
	await state.gate;
	const name = topic.slice('__group:'.length);
	if (state.queue) return state.queue(() => state[name].join(ws, context.platform, state.role) && state.admit);
	return name === 'asked' || state.delegate ? state[name].hooks.subscribe(ws, topic, context) : false;
}

export function unsubscribe(ws, topic, context) {
	state.asked.hooks.unsubscribe(ws, topic, context);
	state.opened.hooks.unsubscribe(ws, topic, context);
	state.single.hooks.unsubscribe(ws, topic, context);
	state.room.hooks.unsubscribe(ws, topic, context);
	if (topic === 'room') state.room.leave(ws, context.platform);
}

export function close(ws, context) {
	for (const group of [state.asked, state.opened, state.room, state.single]) group.hooks.close(ws, context);
}
