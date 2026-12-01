const SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
const closed = new Map();

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'probe-topic-boundary') {
		const membership = ws.getUserData()[SUBSCRIPTIONS];
		const tooLong = 'x'.repeat(257);
		let rawRefused = false, logicalRefused = false;
		try { ws.subscribe(tooLong); } catch (error) { rawRefused = error instanceof TypeError; }
		try { membership.add(tooLong); } catch (error) { logicalRefused = error instanceof TypeError; }
		const valid = ws.subscribe('café');
		ws.unsubscribe('café');
		platform.send(ws, 'probe', 'topic-boundary', { rawRefused, logicalRefused, valid, retained: membership.has(tooLong) });
	} else if (msg.type === 'arm') {
		const ud = ws.getUserData();
		ud.closeProbe = msg.id;
		if (msg.mode === 'valid') await platform.subscribe(ws, 'close:kept');
		else if (msg.mode === 'revoked') {
			const { proxy, revoke } = Proxy.revocable(new Set(), {});
			revoke();
			ud[SUBSCRIPTIONS] = proxy;
		} else if (msg.mode === 'prototype-trap') ud[SUBSCRIPTIONS] = new Proxy({}, { getPrototypeOf() { throw new Error('prototype trap'); } });
		else if (msg.mode === 'impostor') ud[SUBSCRIPTIONS] = Object.create(Set.prototype);
		else ud[SUBSCRIPTIONS] = msg.value;
		platform.send(ws, 'probe', 'armed', { id: msg.id });
		ws.end(1000, 'finished');
	} else if (msg.type === 'report') {
		platform.send(ws, 'probe', 'reported', { id: msg.id, closed: closed.get(msg.id), connections: platform.connections });
	}
}

export function close(ws, ctx) {
	const ud = ws.getUserData();
	if (!ud.closeProbe) return;
	const result = { isSet: ctx.subscriptions instanceof Set, same: ctx.subscriptions === ud[SUBSCRIPTIONS], topics: [], completed: false };
	closed.set(ud.closeProbe, result);
	for (const topic of ctx.subscriptions) result.topics.push(topic);
	result.completed = true;
}
