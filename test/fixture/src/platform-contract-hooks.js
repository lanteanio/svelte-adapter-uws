import { assertPlatformContract } from 'svelte-adapter-uws/platform-contract';

// Codecs for the batch commit report. Each throws on an entry carrying
// `boom`; otherwise it declines the frame, so capable clients read JSON.
const COMMIT_STATELESS = {
	capability: 'fixture.commit:1',
	schemaVersion: 1,
	encode(_event, data) {
		if (data && data.boom) throw new Error('codec boom');
		return null;
	}
};
const COMMIT_STATEFUL = {
	capability: 'fixture.commitstate:1',
	schemaVersion: 1,
	state: { onAttach() { return {}; } },
	encode(_event, data) {
		const updates = data && Array.isArray(data.updates) ? data.updates : [data];
		if (updates.some((update) => update && update.boom)) throw new Error('codec boom');
		return null;
	}
};

/**
 * Handler hooks that activate against an explicit platform contract. A
 * platform object does not name its adapter, so the host that serves these
 * hooks passes the declaration its platform satisfies.
 * @param {import('svelte-adapter-uws/platform-contract').PlatformContract} contract
 */
export function platformContractHooks(contract) {
	let nextId = 0;
	const socketIds = new WeakMap();
	const closedSends = new Map();
	const sockets = new Map();
	// What publishRateFor answers before any sample window has completed.
	let initialRate;

	function init({ platform }) {
		assertPlatformContract(platform, contract, { context: 'worker' });
		initialRate = platform.pressure.publishRateFor('rate:never');
		platform.authorizeDelivery((ws, delivery) => {
			if (delivery.event === 'close-during-send' && ws.getUserData().closeDelivery) ws.close();
			return true;
		});
	}

	function open(ws, { platform }) {
		assertPlatformContract(platform, contract, { context: 'connection' });
		const id = ++nextId;
		socketIds.set(ws, id);
		sockets.set(id, ws);
		const members = [];
		for (const member in platform) members.push(member);
		platform.send(ws, 'contract', 'members', { id, members: members.sort(), requestId: platform.requestId });
	}

	async function message(ws, { data, platform }) {
		const request = JSON.parse(Buffer.from(data).toString());
		if (request.type === 'commit-batch') {
			await platform.subscribe(ws, request.topic);
			const committed = [];
			let error = null;
			let result = null;
			try {
				result = platform.publishWireBatch(request.topic, 'item', request.items.map((item) => ({ data: item, seq: item.seq })),
					request.stateful ? COMMIT_STATEFUL : COMMIT_STATELESS,
					{ onCommit: (entry) => committed.push({ index: entry.index, n: entry.data.n, seq: entry.seq ?? null }) });
			} catch (cause) { error = cause.message; }
			platform.send(ws, 'contract', 'commit-report', { ref: request.ref, result, committed, error });
			return;
		}
		if (request.type === 'rate-probe') {
			// Publish request.perTick messages to each of request.topics topics
			// every 100 ms for request.durationMs, then read the per-topic
			// estimates out of the last completed sample window.
			const topics = Array.from({ length: request.topics }, (_, i) => 'rate:' + i);
			for (const topic of topics) await platform.subscribe(ws, topic);
			const tick = setInterval(() => {
				for (const topic of topics) for (let k = 0; k < request.perTick; k++) platform.publish(topic, 'r', k);
			}, 100);
			await new Promise((resolve) => setTimeout(resolve, request.durationMs));
			clearInterval(tick);
			const pressure = platform.pressure;
			let invalid = null;
			try { pressure.publishRateFor(42); } catch (cause) { invalid = cause.name; }
			platform.send(ws, 'contract', 'rate-report', {
				ref: request.ref,
				initialRate,
				sampled: pressure.sampledAt !== null,
				rates: topics.map((topic) => pressure.publishRateFor(topic)),
				cold: pressure.publishRateFor('rate:cold'),
				frozen: Object.isFrozen(pressure.publishRateFor(topics[0])),
				enumerable: Object.keys(pressure).includes('publishRateFor'),
				topPublishers: pressure.topPublishers.length,
				publishRate: pressure.publishRate,
				invalid
			});
			// Two more sample windows with nothing published.
			await new Promise((resolve) => setTimeout(resolve, request.quietMs));
			platform.send(ws, 'contract', 'rate-quiet', { ref: request.ref, rate: platform.pressure.publishRateFor(topics[0]) });
			return;
		}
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

	function close(ws, { platform }) {
		const id = socketIds.get(ws);
		sockets.delete(id);
		// The native close callback still owns the handle; probe after it returns.
		setTimeout(() => {
			const before = platform.closedWsAborts;
			const result = platform.send(ws, 'contract', 'late', null);
			closedSends.set(id, { result, aborts: platform.closedWsAborts - before });
		}, 0);
	}

	return { init, open, message, close };
}
