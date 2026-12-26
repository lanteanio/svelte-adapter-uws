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
// A stateless codec whose `state` read throws once its trap is sprung. The
// delivery policy springs it when the first entry reaches a socket, so the
// next entry's publish throws after one entry was delivered: every value has
// a JSON form and the codec never throws on encode, so nothing refuses the
// batch up front.
const trappedCommitCodec = (trap) => ({
	capability: COMMIT_STATELESS.capability,
	schemaVersion: 1,
	encode: COMMIT_STATELESS.encode,
	get state() {
		if (trap.sprung) throw new Error('state boom');
		return undefined;
	}
});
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
	// A batch to publish from inside the delivery policy's next decision.
	let deferredBatch = null;
	// A socket to tell, from inside a delivery decision, that the policy ran.
	let orderProbe = null;
	// The trap of the trapped codec in use, sprung by the next delivered item.
	let stateTrap = null;

	// The fixture items over the wire: `jsonBoom` becomes a payload whose
	// toJSON throws, the same delivery failure on every surface.
	const batchEntries = (items) => items.map((item) => ({
		data: item.jsonBoom ? { n: item.n, toJSON() { throw new Error('json boom'); } } : item,
		seq: item.seq
	}));
	const describeError = (cause) => cause instanceof AggregateError
		? { name: 'AggregateError', messages: cause.errors.map((error) => error.message) }
		: { name: cause.name, messages: [cause.message] };

	function init({ platform }) {
		assertPlatformContract(platform, contract, { context: 'worker' });
		initialRate = platform.pressure.publishRateFor('rate:never');
		platform.authorizeDelivery((ws, delivery) => {
			if (delivery.event === 'close-during-send' && ws.getUserData().closeDelivery) ws.close();
			if (stateTrap !== null && delivery.event === 'item') stateTrap.sprung = true;
			if (orderProbe !== null && delivery.event === 'item') {
				const probe = orderProbe;
				orderProbe = null;
				platform.send(probe, 'contract', 'policy-side', null);
			}
			if (delivery.event === 'trigger-deferred' && deferredBatch !== null) {
				const batch = deferredBatch;
				deferredBatch = null;
				// Published while the policy is deciding: the call is deferred and
				// reports when it runs, after this decision.
				platform.publishWireBatch(batch.topic, 'item', batchEntries(batch.items), COMMIT_STATELESS,
					{ onCommit: (entry) => batch.committed.push(entry.data.n) });
				batch.duringDecision = batch.committed.length;
			}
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
		if (request.type === 'join-and-send') {
			const granted = platform.subscribe(ws, request.topic);
			platform.publish(request.topic, 'immediate', request.topic);
			const removed = platform.unsubscribe(ws, request.topic);
			const reason = await granted;
			platform.send(ws, 'contract', 'join-result', { removed, reason, held: platform.subscribers(request.topic) });
			return;
		}
		if (request.type === 'commit-batch') {
			await platform.subscribe(ws, request.topic);
			const committed = [];
			let error = null;
			let result = null;
			let thrown = null;
			const onCommit = request.badHook ? 'not a function' : (entry) => {
				if (request.hookThrows) throw new Error('hook boom');
				if (request.orderProbe && entry.index === 0) platform.send(ws, 'contract', 'hook-side', null);
				committed.push({ index: entry.index, n: entry.data.n, seq: entry.seq ?? null });
			};
			if (request.orderProbe) orderProbe = ws;
			const wire = request.trapState
				? trappedCommitCodec(stateTrap = { sprung: false })
				: request.stateful ? COMMIT_STATEFUL : COMMIT_STATELESS;
			try {
				result = platform.publishWireBatch(request.topic, 'item', batchEntries(request.items), wire, { onCommit });
			} catch (cause) {
				error = cause.message;
				thrown = describeError(cause);
			} finally {
				stateTrap = null;
			}
			platform.send(ws, 'contract', 'commit-report', { ref: request.ref, result, committed, error, thrown });
			return;
		}
		if (request.type === 'deferred-batch') {
			await platform.subscribe(ws, request.topic);
			const batch = { topic: request.topic, items: request.items, committed: [], duringDecision: null };
			deferredBatch = batch;
			platform.send(ws, 'contract', 'trigger-deferred', null);
			setTimeout(() => {
				platform.send(ws, 'contract', 'deferred-report', { ref: request.ref, duringDecision: batch.duringDecision, committed: batch.committed });
			}, 50);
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
			const invalidLimits = [0, -1, 1.5, '5', undefined].filter((limit) => {
				try { pressure.topPublishRates(limit); return true; } catch (cause) { return cause.name !== 'TypeError'; }
			});
			platform.send(ws, 'contract', 'rate-report', {
				ref: request.ref,
				initialRate,
				sampled: pressure.sampledAt !== null,
				rates: topics.map((topic) => pressure.publishRateFor(topic)),
				cold: pressure.publishRateFor('rate:cold'),
				frozen: Object.isFrozen(pressure.publishRateFor(topics[0])),
				enumerable: ['publishRateFor', 'topPublishRates'].some((key) => Object.keys(pressure).includes(key)),
				invalidLimits,
				top: pressure.topPublishRates(20),
				every: pressure.topPublishRates(1000),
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
			let before;
			// The test can end its dev server before this runs. Its platform throws then.
			try { before = platform.closedWsAborts; } catch { return; }
			const result = platform.send(ws, 'contract', 'late', null);
			closedSends.set(id, { result, aborts: platform.closedWsAborts - before });
		}, 0);
	}

	return { init, open, message, close };
}
