import { subscribe } from './hooks.ws.hook-join.js';
export * from './hooks.ws.hook-join.js';

export async function subscribeBatch(ws, topics) {
	const answers = {};
	for (const topic of topics) if (await subscribe(ws, topic) === false) answers[topic] = false;
	return answers;
}
