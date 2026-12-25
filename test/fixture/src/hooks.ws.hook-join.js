// Every hook an application has joins the topic itself with ws.subscribe(), as
// code from before the hooks decided does. A page steers it with messages.

const waits = [];
const refused = new WeakMap();

export async function subscribe(ws, topic) {
	if (topic.startsWith('late')) await new Promise((resolve) => { waits.push(resolve); });
	if (refused.get(ws) === topic) return false;
	if (!topic.startsWith('recover')) ws.subscribe(topic);
}

export function resume(ws, { lastSeenSeqs }) {
	for (const topic of Object.keys(lastSeenSeqs)) ws.subscribe(topic);
}

export async function message(ws, { data, platform }) {
	const { join, refuse, go, check, options } = JSON.parse(Buffer.from(data).toString());
	if (join) ws.subscribe(join);
	if (refuse) refused.set(ws, refuse);
	if (go) waits.shift()?.();
	if (check) platform.send(ws, 'checks', 'checked', { topic: check, denial: await platform.checkSubscribe(ws, check, options) });
}
