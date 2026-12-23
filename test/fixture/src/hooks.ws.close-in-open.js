// Fixture handler whose open hook takes the steps of `/ws?steps=end,close`, after
// an upgrade hook that waited `wait` milliseconds or not at all.

import { upgradeResponse } from 'svelte-adapter-uws/upgrade-response';

const calls = new Map();

const STEPS = {
	end: (ws) => ws.end(4403, 'user_banned'),
	again: (ws) => ws.end(1000),
	close: (ws) => ws.close(),
	send: (ws) => ws.send('hello'),
	subscribe: (ws) => ws.subscribe('news'),
	cork: (ws) => ws.cork(() => { ws.send('hello'); ws.end(4403, 'user_banned'); })
};

export function upgrade({ url }) {
	const query = new URLSearchParams(url.split('?')[1]);
	const answer = upgradeResponse({ id: query.get('id'), steps: query.get('steps') }, { 'x-bye': 'yes' });
	const wait = Number(query.get('wait'));
	return wait ? new Promise((resolve) => setTimeout(resolve, wait, answer)) : answer;
}

export function open(ws) {
	const { id, steps } = ws.getUserData();
	if (!id) return;
	calls.set(id, ['open']);
	for (const step of steps.split(',')) {
		try { STEPS[step](ws); } catch { /* a closed socket refuses it */ }
	}
}

export function message(ws, { data, platform }) {
	platform.send(ws, 'probe', 'calls', calls.get(JSON.parse(Buffer.from(data).toString()).id));
}

export function close(ws, { code, message }) {
	calls.get(ws.getUserData().id)?.push('close ' + code + ' ' + Buffer.from(message));
}
