// Fixture handler that takes the steps of `/ws?steps=end,close` with a connection:
// in the open hook, after an upgrade hook that waited `wait` milliseconds or not at
// all, or in a `ws.cork()` of what `from` names.

import { upgradeResponse } from 'svelte-adapter-uws/upgrade-response';

const calls = new Map();

const STEPS = {
	freeze: (ws) => Object.freeze(ws.getUserData()),
	end: (ws) => ws.end(4403, 'user_banned'),
	again: (ws) => ws.end(1000),
	close: (ws) => ws.close(),
	send: (ws) => ws.send('hello'),
	subscribe: (ws) => ws.subscribe('news'),
	cork: (ws) => ws.cork(() => { ws.send('hello'); ws.end(4403, 'user_banned'); })
};

export function upgrade({ url }) {
	const query = new URLSearchParams(url.split('?')[1]);
	const answer = upgradeResponse({ id: query.get('id'), steps: query.get('steps'), from: query.get('from') }, { 'x-bye': 'yes' });
	const wait = Number(query.get('wait'));
	return wait ? new Promise((resolve) => setTimeout(resolve, wait, answer)) : answer;
}

export function attribution({ id }) {
	if (id?.startsWith('refused')) throw new Error('No such tenant');
	return null;
}

function take(ws) {
	for (const step of ws.getUserData().steps.split(',')) {
		try { STEPS[step](ws); } catch { /* a closed socket refuses it */ }
	}
}

export async function open(ws) {
	const { id, from } = ws.getUserData();
	if (!id) return;
	calls.set(id, ['open']);
	if (!from) take(ws);
	if (from === 'timer') setTimeout(() => ws.cork(() => take(ws)), 10);
	if (from === 'await') {
		await new Promise((resolve) => setImmediate(resolve));
		ws.cork(() => take(ws));
	}
}

export function message(ws, { data, platform }) {
	if (ws.getUserData().from) return void ws.cork(() => take(ws));
	platform.send(ws, 'probe', 'calls', calls.get(JSON.parse(Buffer.from(data).toString()).id));
}

export function close(ws, { code, message }) {
	calls.get(ws.getUserData().id)?.push('close ' + code + ' ' + Buffer.from(message));
}
