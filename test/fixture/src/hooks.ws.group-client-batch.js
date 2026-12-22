// The groups of hooks.ws.group-client.js behind a `subscribeBatch` hook: it joins
// the group for the group's own topic and refuses it afterwards, and it joins
// another one for an ordinary topic.
export { open, unsubscribe, close } from './hooks.ws.group-client.js';

const state = globalThis.__groupClientFixture;

export async function subscribeBatch(ws, topics, { platform }) {
	const denials = {};
	state.calls.push([...topics]);
	for (const topic of topics) {
		if (topic === '__group:asked') state.asked.join(ws, platform);
		if (topic === 'room') state.room.join(ws, platform);
		else denials[topic] = 'UNAUTHENTICATED';
	}
	await null;
	if (state.admit) return denials;
	throw new Error('hook fixture');
}
