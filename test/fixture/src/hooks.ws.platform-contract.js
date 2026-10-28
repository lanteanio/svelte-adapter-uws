let nextId = 0;
const socketIds = new WeakMap();
const closedSends = new Map();
const sockets = new Map();

export function init({ platform }) {
	platform.authorizeDelivery((ws, delivery) => {
		if (delivery.event === 'close-during-send' && ws.getUserData().closeDelivery) ws.close();
		return true;
	});
}

export function open(ws, { platform }) {
	const id = ++nextId;
	socketIds.set(ws, id);
	sockets.set(id, ws);
	const members = [];
	for (const member in platform) members.push(member);
	platform.send(ws, 'contract', 'members', { id, members: members.sort(), requestId: platform.requestId });
}

export async function message(ws, { data, platform }) {
	const request = JSON.parse(Buffer.from(data).toString());
	if (request.type === 'reentrant-send') {
		const target = sockets.get(request.id);
		const targetData = target.getUserData();
		const observerData = ws.getUserData();
		targetData.closeDelivery = true;
		await platform.subscribe(target, 'contract');
		await platform.subscribe(ws, 'contract');
		const before = platform.closedWsAborts;
		let error = null;
		try {
			if (request.lane === 'publish') platform.publish('contract', 'close-during-send', request.ref);
			else if (request.lane === 'game') platform.publishGame(null, 'contract', 'close-during-send', request.ref);
			else if (request.lane === 'sendTo') platform.sendTo((data) => data === targetData || data === observerData, 'contract', 'close-during-send', request.ref);
			else platform.adviseReconnect({ windowMs: 100, close: false, filter: (data) => {
				if (data === targetData) { target.close(); return true; }
				return data === observerData;
			} });
		} catch (cause) { error = cause.message; }
		platform.send(ws, 'contract', 'reentrant-report', { ref: request.ref, error, aborts: platform.closedWsAborts - before });
		return;
	}
	if (request.type === 'closed-send-report') platform.send(ws, 'contract', 'closed-send', { ref: request.ref, report: closedSends.get(request.id) ?? null });
}

export function close(ws, { platform }) {
	const id = socketIds.get(ws);
	sockets.delete(id);
	// The native close callback still owns the handle; probe after it returns.
	setTimeout(() => {
		const before = platform.closedWsAborts;
		const result = platform.send(ws, 'contract', 'late', null);
		closedSends.set(id, { result, aborts: platform.closedWsAborts - before });
	}, 0);
}
