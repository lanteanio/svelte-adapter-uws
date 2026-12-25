// The three socket surfaces, driven through the SAME scenarios, asserted to
// give the SAME client-visible answer.
//
// WHY THIS EXISTS, and why the source-scanning oracle is not enough. An
// adversarial pass neutered the shared policy on one surface at a time by
// changing only the ARGUMENTS at a call site - `armed: false`, `held: !isNew`,
// `cancelled: false`, `hasResumeHook: false`. The call stays, so the call counts
// are unchanged; no spelling changes, so no pattern matches; the predicate's own
// truth table is untouched, so it stays green. Fifteen such mutations survived
// every check the project had, including "production's wire-subscribe gate is
// dead". Seven of them also survived all sixteen behavioural suites, because
// each suite drives ONE surface and a mutation applied to one surface is
// invisible to a test that never asks the others.
//
// A source scan cannot see arguments; only behaviour can. And the property that
// makes behaviour cheap to check here is that the three surfaces are supposed to
// AGREE: neutering one makes it disagree with the other two, whatever the
// spelling. So each scenario below runs on all three and the answers are
// compared to each other, not to a hardcoded expectation - though the expected
// answer is pinned too, so that neutering all three the same way is caught as
// well.
//
// Production needs the native binding and a built fixture; when it is absent the
// suite still runs the two in-process surfaces against each other rather than
// skipping wholesale, and says so.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { createGroup } from '../src/plugins/groups/server.js';
import { authorizeReplay } from '../src/plugins/replay/server.js';
import { isSubscriptionSettled } from '../src/subscriptions.js';

const SUBSCRIPTIONS_SLOT = Symbol.for('adapter-uws.ws.subscriptions');

/** Teardown registered by whichever adapters a scenario booted. */
let teardown = [];

afterEach(async () => {
	for (const fn of teardown.reverse()) {
		try { await fn(); } catch { /* already down */ }
	}
	teardown = [];
});

// The app handler every surface is given. Its `subscribe` export is a real
// groups-plugin side-effect hook and retains that hook's marker, so it does not
// take the topic decision back from the server-grant model or disarm the gate.
// A `message` hook provides the trusted server-side grant, mirroring
// test/fixture/src/hooks.ws.grant.js so production runs the same shape.
// Must stay identical to test/fixture/src/hooks.ws.grant.js. `size` alone is not
// enough: a private cap that COUNTS by iterating the Set would read the real
// (small) membership and evade the probe entirely, so the iteration protocol is
// shadowed to agree with the reported size. Topics added meanwhile raise it, because the
// runtime counts a membership only when the size grows.
function shadowSubscriptionSize(subscriptions, size) {
	const plain = Object.getPrototypeOf(subscriptions);
	const real = () => Reflect.get(plain, 'size', subscriptions);
	const more = size - real();
	Object.defineProperty(subscriptions, 'size', { configurable: true, get: () => real() + more });
	Object.defineProperty(subscriptions, Symbol.iterator, {
		configurable: true,
		value: function* shadowedIterator() {
			yield* plain[Symbol.iterator].call(subscriptions);
			for (let index = 0; index < more; index++) yield `__cap-probe-filler:${index}`;
		}
	});
}

function unshadowSubscriptionSize(subscriptions) {
	delete subscriptions.size;
	delete subscriptions[Symbol.iterator];
}

function grantHandler() {
	const group = createGroup('policy-lobby');
	const delayed = new WeakMap();
	const delayedByTopic = new Map();
	const replayStoreCalls = new Map();
	const heldReplayReads = new Map();
	const replayResults = new Map();
	const heldReplaySockets = new Map();
	const pluginSubscribe = group.hooks.subscribe;
	async function subscribe(ws, topic, { platform }) {
		platform.send(ws, 'probe', 'hook-entered', { topic });
		if (topic === 'delayed-room') {
			const gate = delayed.get(ws);
			if (gate) await gate.promise;
			return;
		}
		return pluginSubscribe(ws, topic, { platform });
	}
	// Keep the real plugin hook's side-effect-only marker on the instrumented
	// wrapper. Otherwise the wrapper itself would disarm the grant policy and
	// the differential would be asking a different question.
	for (const symbol of Object.getOwnPropertySymbols(pluginSubscribe)) {
		Object.defineProperty(subscribe, symbol, Object.getOwnPropertyDescriptor(pluginSubscribe, symbol));
	}

	return {
		subscribe,
		unsubscribe: group.hooks.unsubscribe,
		close: group.hooks.close,
		// Mirrors test/fixture/src/hooks.ws.grant.js, which is what production
		// runs. Both must stay the same shape or the differential is comparing
		// three servers that were asked different questions.
		async resume(ws, { lastSeenSeqs, platform }) {
			if (lastSeenSeqs?.['game-resume'] != null) {
				platform.publishGame(ws, 'game-resume', 'own-game', 1);
				platform.publishGame(null, 'game-resume', 'server-game', 2);
			}
			platform.send(ws, 'probe', 'resume-topics', { topics: Object.keys(lastSeenSeqs || {}) });
		},
		async message(ws, { data, platform }) {
			let msg;
			try { msg = JSON.parse(Buffer.from(data).toString()); } catch { return; }
			if (msg?.type === 'grant') {
				const denial = await platform.subscribe(ws, msg.topic);
				platform.send(ws, 'probe', 'granted', { topic: msg.topic, denial: denial ?? null });
			}
			if (msg?.type === 'epoch-probe') {
				platform.send(ws, msg.topic, 'numbered', 1, { seq: 7 });
				platform.send(ws, msg.topic, 'plain', 2, { seq: false, epoch: 123 });
			}
			if (msg?.type === 'cap-probe') {
				const subscriptions = ws.getUserData()?.[SUBSCRIPTIONS_SLOT];
				if (!(subscriptions instanceof Set)) throw new Error('cap probe has no subscription Set');
				shadowSubscriptionSize(subscriptions, msg.size);
				let denial;
				try { denial = await platform.subscribe(ws, msg.topic); }
				finally { unshadowSubscriptionSize(subscriptions); }
				platform.send(ws, 'probe', 'cap-result', {
					topic: msg.topic,
					denial: denial ?? null,
					held: subscriptions.has(msg.topic)
				});
			}
			// Arm/disarm WITHOUT subscribing, so the caller can drive the
			// client-facing wire lanes at a chosen size. The platform lane above
			// covers 2 of the 5 canonical cap call sites; the other three are only
			// reachable from a client frame.
			if (msg?.type === 'cap-arm') {
				const subscriptions = ws.getUserData()?.[SUBSCRIPTIONS_SLOT];
				if (!(subscriptions instanceof Set)) throw new Error('cap probe has no subscription Set');
				shadowSubscriptionSize(subscriptions, msg.size);
				platform.send(ws, 'probe', 'cap-armed', { size: msg.size });
			}
			if (msg?.type === 'cap-disarm') {
				const subscriptions = ws.getUserData()?.[SUBSCRIPTIONS_SLOT];
				if (subscriptions instanceof Set) unshadowSubscriptionSize(subscriptions);
				platform.send(ws, 'probe', 'cap-disarmed', { held: [...subscriptions] });
			}
			if (msg?.type === 'observe-check') {
				const denial = await platform.checkSubscribe(ws, msg.topic, { requireGrant: true });
				platform.send(ws, 'probe', 'observe-result', { topic: msg.topic, ref: msg.ref, denial: denial ?? null });
			}
			if (msg?.type === 'replay') {
				await authorizeReplay(ws, msg.topic, platform, msg.reqId, async (reqId, send) => {
					replayStoreCalls.set(String(reqId), (replayStoreCalls.get(String(reqId)) ?? 0) + 1);
					await Promise.resolve();
					send('msg', { reqId, seq: 1, event: 'stored', data: { topic: msg.topic, since: msg.since } });
					send('end', { reqId });
				});
			}
			// An external store whose read stays open until `release-replay-read`, so
			// a test can end the membership while the read is in flight. Not awaited:
			// the release can arrive as a later message on this same connection.
			if (msg?.type === 'replay-held') {
				const key = String(msg.reqId);
				heldReplaySockets.set(key, ws);
				void authorizeReplay(ws, msg.topic, platform, msg.reqId, async (reqId, send) => {
					const read = new Promise((resolve) => { heldReplayReads.set(key, resolve); });
					platform.send(ws, 'probe', 'replay-read-started', { reqId });
					await read;
					if (send('msg', { reqId, seq: 1, event: 'stored', data: { topic: msg.topic } })) send('end', { reqId });
				}).then(
					(result) => { replayResults.set(key, result); },
					(error) => { replayResults.set(key, 'threw: ' + error.message); }
				);
			}
			if (msg?.type === 'release-replay-read') {
				const release = heldReplayReads.get(String(msg.reqId));
				heldReplayReads.delete(String(msg.reqId));
				heldReplaySockets.delete(String(msg.reqId));
				release?.();
				platform.send(ws, 'probe', 'replay-read-released', { reqId: msg.reqId, released: release !== undefined });
			}
			if (msg?.type === 'replay-result') {
				const key = String(msg.reqId);
				platform.send(ws, 'probe', 'replay-result', {
					reqId: msg.reqId,
					queryId: msg.queryId,
					settled: replayResults.has(key),
					result: replayResults.get(key) ?? null
				});
			}
			// Whether the connection that opened a held replay has closed as far as
			// its subscription registry is concerned, so a test releases the read only
			// once the close has landed.
			if (msg?.type === 'held-replay-settled') {
				const held = heldReplaySockets.get(String(msg.reqId));
				platform.send(ws, 'probe', 'held-replay-settled', {
					reqId: msg.reqId,
					queryId: msg.queryId,
					settled: held !== undefined && isSubscriptionSettled(held)
				});
			}
			if (msg?.type === 'revoke') {
				const revoked = platform.unsubscribe(ws, msg.topic);
				platform.send(ws, 'probe', 'revoked', { topic: msg.topic, revoked });
			}
			if (msg?.type === 'replay-store-count') {
				platform.send(ws, 'probe', 'replay-store-count', {
					reqId: msg.reqId,
					queryId: msg.queryId,
					count: replayStoreCalls.get(String(msg.reqId)) ?? 0
				});
			}
			if (msg?.type === 'start-delayed-grant') {
				let release;
				const promise = new Promise((resolve) => { release = resolve; });
				const gate = { promise, release };
				delayed.set(ws, gate);
				delayedByTopic.set(msg.topic, gate);
				void platform.subscribe(ws, msg.topic).then((denial) => {
					platform.send(ws, 'probe', 'delayed-result', { topic: msg.topic, denial: denial ?? null });
				});
			}
			if (msg?.type === 'release-delayed') {
				const gate = delayed.get(ws) ?? delayedByTopic.get(msg.topic);
				gate?.release();
				delayed.delete(ws);
				if (delayedByTopic.get(msg.topic) === gate) delayedByTopic.delete(msg.topic);
				platform.send(ws, 'probe', 'delayed-released', { topic: msg.topic });
			}
			if (msg?.type === 'revoke-delayed') {
				const revoked = platform.unsubscribe(ws, msg.topic);
				const gate = delayed.get(ws);
				gate?.release();
				delayed.delete(ws);
				if (delayedByTopic.get(msg.topic) === gate) delayedByTopic.delete(msg.topic);
				platform.send(ws, 'probe', 'delayed-revoked', { topic: msg.topic, revoked });
			}
		}
	};
}

/**
 * A uniform client over whichever transport the surface uses.
 * @param {any} raw - an object with send/waitFor/close
 */
function clientApi(raw) {
	return {
		send: (obj) => raw.send(obj),
		/** The answer to a subscribe with this ref, as {type, reason}. */
		async subscribeAnswer(topic, ref) {
			raw.send({ type: 'subscribe', topic, ref });
			const hit = await raw.waitFor((p) => p?.ref === ref && p?.topic === topic, 2000);
			if (hit === null) return { type: '(no answer)', reason: null };
			const p = hit.parsed ?? hit;
			return { type: p.type, reason: p.reason ?? null };
		},
		async epochProbe(topic, ref) {
			raw.send({ type: 'subscribe', topic, ref });
			const ack = await raw.waitFor((p) => p?.ref === ref && p?.type === 'subscribed' && p?.topic === topic, 2000);
			if (ack === null) return '(no subscription)';
			const { epoch } = ack.parsed ?? ack;
			raw.send({ type: 'epoch-probe', topic });
			const numbered = await raw.waitFor((p) => p?.topic === topic && p?.event === 'numbered', 2000);
			const plain = await raw.waitFor((p) => p?.topic === topic && p?.event === 'plain', 2000);
			if (numbered === null || plain === null) return '(missing event)';
			const frame = numbered.parsed ?? numbered;
			return {
				seq: frame.seq,
				matchesEpoch: Number.isInteger(epoch) && frame.epoch === epoch,
				plain: plain.parsed ?? plain
			};
		},
		/** Subscribe and prove whether the app/plugin hook chain was entered. */
		async subscribeWithHookProbe(topic, ref) {
			raw.send({ type: 'subscribe', topic, ref });
			const answer = await raw.waitFor((p) => p?.ref === ref && p?.topic === topic, 2000);
			const hook = await raw.waitFor((p) => p?.event === 'hook-entered' && p?.data?.topic === topic, 200);
			const p = answer === null ? null : (answer.parsed ?? answer);
			return {
				type: p === null ? '(no answer)' : p.type,
				reason: p?.reason ?? null,
				hookEntered: hook !== null
			};
		},
		/** Batch subscribe with one hook-entry bit per topic. */
		async batchWithHookProbe(topics, ref) {
			raw.send({ type: 'subscribe-batch', topics, ref });
			const result = {};
			for (const topic of topics) {
				const answer = await raw.waitFor((p) => p?.ref === ref && p?.topic === topic, 2000);
				const hook = await raw.waitFor((p) => p?.event === 'hook-entered' && p?.data?.topic === topic, 200);
				result[topic] = {
					type: answer === null ? '(no answer)' : (answer.parsed ?? answer).type,
					hookEntered: hook !== null
				};
			}
			return result;
		},
		/** Revoke a trusted subscribe while its plugin hook is awaiting. */
		async revokeDelayedGrant(topic) {
			raw.send({ type: 'start-delayed-grant', topic });
			const entered = await raw.waitFor((p) => p?.event === 'hook-entered' && p?.data?.topic === topic, 2000);
			raw.send({ type: 'revoke-delayed', topic });
			const revoked = await raw.waitFor((p) => p?.event === 'delayed-revoked' && p?.data?.topic === topic, 2000);
			const result = await raw.waitFor((p) => p?.event === 'delayed-result' && p?.data?.topic === topic, 2000);
			return {
				hookEntered: entered !== null,
				revoked: revoked === null ? null : Boolean((revoked.parsed ?? revoked).data?.revoked),
				denial: result === null ? '(no answer)' : ((result.parsed ?? result).data?.denial ?? null)
			};
		},
		async gameRecovery(topic, ref) {
			raw.send({ type: 'subscribe', topic, ref, recover: { offset: 0 } });
			expect(await raw.waitFor(p => p?.ref === ref && p.type === 'subscribed', 2000)).not.toBeNull();
			expect(await raw.waitFor(p => p?.event === 'server-game', 2000)).not.toBeNull();
			return raw.frames.flatMap(frame => {
				const p = JSON.parse(frame);
				return p.topic === topic && p.event ? [p.event] : [];
			});
		},
		/**
		 * Subscribe WITH a recover offset, and report both the answer and whether
		 * any replay history came back. The recover lane was invisible to this
		 * suite, which is why `cancelled: false` and `hasResumeHook: false`
		 * survived every check the project had.
		 */
		async subscribeRecovering(topic, ref) {
			raw.send({ type: 'subscribe', topic, ref, recover: { offset: 0 } });
			const hit = await raw.waitFor((p) => p?.ref === ref && p?.topic === topic, 2000);
			const replay = await raw.waitFor((p) => p?.event === 'resume-topics', 300);
			const p = hit === null ? null : (hit.parsed ?? hit);
			const seen = replay === null ? null : ((replay.parsed ?? replay).data?.topics ?? null);
			return {
				type: p === null ? '(no answer)' : p.type,
				// Only whether THIS topic's history was served - the list may carry
				// other topics from earlier scenarios on the same connection.
				servedHistory: Array.isArray(seen) ? seen.includes(topic) : false
			};
		},
		/** The observer lane, which decides whether a connection may watch a topic. */
		async observe(topic, ref) {
			raw.send({ type: 'observe-check', topic, ref });
			const hit = await raw.waitFor((p) => p?.event === 'observe-result' && p?.data?.ref === ref, 2000);
			return hit === null ? '(no answer)' : ((hit.parsed ?? hit).data?.denial ?? null);
		},
		async replay(topic, reqId) {
			raw.send({ type: 'replay', topic, since: 0, reqId });
			const hit = await raw.waitFor((p) => p?.topic === `__replay:${topic}` && p?.data?.reqId === reqId &&
				(p?.event === 'msg' || p?.event === 'denied'), 2000);
			if (hit === null) return { event: '(no answer)' };
			const frame = hit.parsed ?? hit;
			if (frame.event === 'denied') return { event: 'denied', code: frame.data?.code ?? null };
			const end = await raw.waitFor((p) => p?.topic === `__replay:${topic}` && p?.event === 'end' && p?.data?.reqId === reqId, 2000);
			return { event: 'msg', data: frame.data?.data ?? null, ended: end !== null };
		},
		async replayStoreCount(reqId, queryId = 'default') {
			raw.send({ type: 'replay-store-count', reqId, queryId });
			const hit = await raw.waitFor((p) => p?.event === 'replay-store-count' && p?.data?.reqId === reqId && p?.data?.queryId === queryId, 2000);
			return hit === null ? -1 : ((hit.parsed ?? hit).data?.count ?? -1);
		},
		/** Open an external replay whose store read stays held, and wait until the store is reading. */
		async startHeldReplay(topic, reqId) {
			raw.send({ type: 'replay-held', topic, since: 0, reqId });
			return (await raw.waitFor((p) => p?.event === 'replay-read-started' && p?.data?.reqId === reqId, 2000)) !== null;
		},
		async releaseHeldReplay(reqId) {
			raw.send({ type: 'release-replay-read', reqId });
			const hit = await raw.waitFor((p) => p?.event === 'replay-read-released' && p?.data?.reqId === reqId, 2000);
			return hit === null ? false : Boolean((hit.parsed ?? hit).data?.released);
		},
		/** Wait until the connection that opened a held replay has closed on the server. */
		async heldReplaySettled(reqId) {
			for (let attempt = 0; attempt < 40; attempt++) {
				const queryId = `settled-${attempt}`;
				raw.send({ type: 'held-replay-settled', reqId, queryId });
				const hit = await raw.waitFor((p) => p?.event === 'held-replay-settled' && p?.data?.reqId === reqId && p?.data?.queryId === queryId, 2000);
				if (hit === null) return false;
				if ((hit.parsed ?? hit).data?.settled) return true;
				await new Promise((r) => setTimeout(r, 25));
			}
			return false;
		},
		async revoke(topic) {
			raw.send({ type: 'revoke', topic });
			const hit = await raw.waitFor((p) => p?.event === 'revoked' && p?.data?.topic === topic, 2000);
			return hit === null ? null : Boolean((hit.parsed ?? hit).data?.revoked);
		},
		unsubscribeWire(topic) {
			raw.send({ type: 'unsubscribe', topic });
		},
		/** A held replay's terminal frame, and how many history frames reached the client. */
		async heldReplayOutcome(topic, reqId) {
			const own = (p) => p?.topic === `__replay:${topic}` && p?.data?.reqId === reqId;
			const terminal = await raw.waitFor((p) => own(p) && (p.event === 'end' || p.event === 'denied'), 2000);
			// Anything the server wrote behind the terminal frame arrives as well.
			await new Promise((r) => setTimeout(r, 50));
			const history = raw.frames.filter((frame) => {
				try { const p = JSON.parse(frame); return own(p) && p.event === 'msg'; } catch { return false; }
			}).length;
			if (terminal === null) return { terminal: '(no answer)', code: null, history };
			const frame = terminal.parsed ?? terminal;
			return { terminal: frame.event, code: frame.data?.code ?? null, history };
		},
		/** What authorizeReplay resolved to for a held replay, once it settled. */
		async replayResult(reqId) {
			for (let attempt = 0; attempt < 40; attempt++) {
				const queryId = `result-${attempt}`;
				raw.send({ type: 'replay-result', reqId, queryId });
				const hit = await raw.waitFor((p) => p?.event === 'replay-result' && p?.data?.reqId === reqId && p?.data?.queryId === queryId, 2000);
				if (hit === null) return '(no answer)';
				const data = (hit.parsed ?? hit).data;
				if (data?.settled) return data.result;
				await new Promise((r) => setTimeout(r, 25));
			}
			return '(unsettled)';
		},
		async startDelayedGrant(topic) {
			raw.send({ type: 'start-delayed-grant', topic });
			const entered = await raw.waitFor((p) => p?.event === 'hook-entered' && p?.data?.topic === topic, 2000);
			return entered !== null;
		},
		async releaseDelayedGrant(topic) {
			raw.send({ type: 'release-delayed', topic });
			const released = await raw.waitFor((p) => p?.event === 'delayed-released' && p?.data?.topic === topic, 2000);
			return released !== null;
		},
		async revokeDelayedOnly(topic) {
			raw.send({ type: 'revoke-delayed', topic });
			const revoked = await raw.waitFor((p) => p?.event === 'delayed-revoked' && p?.data?.topic === topic, 2000);
			return revoked !== null;
		},
		sendRaw(frame) {
			raw.send(frame);
		},
		waitForReplay(topic, reqId) {
			return raw.waitFor((p) => p?.topic === `__replay:${topic}` && p?.data?.reqId === reqId &&
				(p?.event === 'msg' || p?.event === 'denied'), 2000).then(async (hit) => {
				if (hit === null) return { event: '(no answer)' };
				const frame = hit.parsed ?? hit;
				if (frame.event === 'denied') return { event: 'denied', code: frame.data?.code ?? null };
				const end = await raw.waitFor((p) => p?.topic === `__replay:${topic}` && p?.event === 'end' && p?.data?.reqId === reqId, 2000);
				return { event: 'msg', data: frame.data?.data ?? null, ended: end !== null };
			});
		},
		close() {
			raw.close();
		},
		async hookEntered(topic) {
			return (await raw.waitFor(p => p?.event === 'hook-entered' && p?.data?.topic === topic, 200)) !== null;
		},
		async grant(topic) {
			raw.send({ type: 'grant', topic });
			const hit = await raw.waitFor((p) => p?.event === 'granted' && (p?.data?.topic === topic), 2000);
			if (hit === null) return { granted: false, denial: '(no answer)' };
			const p = hit.parsed ?? hit;
			return { granted: p.data?.denial === null, denial: p.data?.denial ?? null };
		},
		/** Exercise the real cap branch without allocating a million Set entries. */
		async capProbe(topic, size) {
			raw.send({ type: 'cap-probe', topic, size });
			const hit = await raw.waitFor((p) => p?.event === 'cap-result' && p?.data?.topic === topic, 2000);
			if (hit === null) return { denial: '(no answer)', held: false };
			const data = (hit.parsed ?? hit).data;
			return { denial: data?.denial ?? null, held: Boolean(data?.held) };
		},
		/**
		 * Arm the shadowed subscription size WITHOUT subscribing, so the next real
		 * wire frame is judged at `size`. `capProbe` above drives only the platform
		 * lane; the cap sites reached from a client frame need the shadow to be in
		 * place already when the frame arrives.
		 */
		async capArm(size) {
			raw.send({ type: 'cap-arm', size });
			return (await raw.waitFor((p) => p?.event === 'cap-armed', 2000)) !== null;
		},
		async capDisarm() {
			raw.send({ type: 'cap-disarm' });
			return (await raw.waitFor((p) => p?.event === 'cap-disarmed', 2000)) !== null;
		},
		/** The answer type for one topic of an already-sent batch frame. */
		async awaitTopic(topic, ref) {
			const hit = await raw.waitFor((p) => p?.ref === ref && p?.topic === topic, 2000);
			return hit === null ? '(no answer)' : (hit.parsed ?? hit).type;
		},
		close: () => raw.close()
	};
}

// ---------------------------------------------------------------------------
// Adapters. Each boots its surface with the wire-subscribe gate ARMED and the
// hook-free handler above, and returns a factory for fresh clients.
// ---------------------------------------------------------------------------

async function bootProduction() {
	const server = await startRealRuntime({ variant: 'grant' });
	teardown.push(() => server.stop());
	return {
		async client() {
			const c = await connectRealClient(server.wsUrl);
			teardown.push(() => c.close());
			return clientApi(c);
		}
	};
}

async function bootTesting() {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer({ authorizeWireSubscribe: true, handler: grantHandler() });
	teardown.push(() => server.close());
	return {
		async client() {
			const { WebSocket } = await import('ws');
			const ws = new WebSocket(server.wsUrl);
			const frames = [];
			ws.on('message', (d) => frames.push(d.toString()));
			await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
			teardown.push(() => { try { ws.terminate(); } catch { /* gone */ } });
			return clientApi(wsClient(ws, frames));
		}
	};
}

async function bootDev() {
	const mod = await import('../src/vite.js');
	const handler = grantHandler();
	const plugin = mod.default({ allowedOrigins: '*', authorizeWireSubscribe: true, handler: '/virtual-ws-handler' });

	const httpServer = createServer();
	await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
	const port = httpServer.address().port;
	teardown.push(() => new Promise((r) => httpServer.close(() => r(undefined))));

	await plugin.configureServer({
		httpServer,
		middlewares: { stack: [], use() {} },
		config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
		async ssrLoadModule() { return { default: handler, ...handler }; }
	});

	return {
		async client() {
			const { WebSocket } = await import('ws');
			const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
			const frames = [];
			ws.on('message', (d) => frames.push(d.toString()));
			await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
			await new Promise((r) => setTimeout(r, 40));
			teardown.push(() => { try { ws.terminate(); } catch { /* gone */ } });
			return clientApi(wsClient(ws, frames));
		}
	};
}

/** The `ws`-based client shape the real-runtime helper exposes, for the two in-process surfaces. */
function wsClient(ws, frames) {
	return {
		frames,
		send: (obj) => ws.send(JSON.stringify(obj)),
		async waitFor(predicate, ms = 500) {
			const deadline = Date.now() + ms;
			for (;;) {
				for (const raw of frames) {
					let parsed = null;
					try { parsed = JSON.parse(raw); } catch { /* non-JSON */ }
					if (predicate(parsed, raw)) return { parsed, raw };
				}
				if (Date.now() >= deadline) return null;
				await new Promise((r) => setTimeout(r, 10));
			}
		},
		close() { try { ws.terminate(); } catch { /* gone */ } }
	};
}

const ADAPTERS = [
	...(hasUWS ? [{ label: 'production', boot: bootProduction }] : []),
	{ label: 'testing', boot: bootTesting },
	{ label: 'dev', boot: bootDev }
];

// ---------------------------------------------------------------------------
// The same three surfaces with the wire-subscribe gate DISARMED - the default
// posture for most applications, and the only one in which the client-facing
// LANDING cap sites are reachable. Armed, authorization refuses an ungranted
// topic before the landing cap can apply, so a private ceiling there would sit
// behind dead code for every armed suite and stay invisible.
// ---------------------------------------------------------------------------

async function bootProductionOpen() {
	const server = await startRealRuntime({ variant: 'capwire' });
	teardown.push(() => server.stop());
	return {
		async client() {
			const c = await connectRealClient(server.wsUrl);
			teardown.push(() => c.close());
			return clientApi(c);
		}
	};
}

async function bootTestingOpen() {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer({ handler: grantHandler() });
	teardown.push(() => server.close());
	return {
		async client() {
			const { WebSocket } = await import('ws');
			const ws = new WebSocket(server.wsUrl);
			const frames = [];
			ws.on('message', (d) => frames.push(d.toString()));
			await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
			teardown.push(() => { try { ws.terminate(); } catch { /* gone */ } });
			return clientApi(wsClient(ws, frames));
		}
	};
}

async function bootDevOpen() {
	const mod = await import('../src/vite.js');
	const handler = grantHandler();
	const plugin = mod.default({ allowedOrigins: '*', handler: '/virtual-ws-handler' });

	const httpServer = createServer();
	await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
	const port = httpServer.address().port;
	teardown.push(() => new Promise((r) => httpServer.close(() => r(undefined))));

	await plugin.configureServer({
		httpServer,
		middlewares: { stack: [], use() {} },
		config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
		async ssrLoadModule() { return { default: handler, ...handler }; }
	});

	return {
		async client() {
			const { WebSocket } = await import('ws');
			const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
			const frames = [];
			ws.on('message', (d) => frames.push(d.toString()));
			await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
			teardown.push(() => { try { ws.terminate(); } catch { /* gone */ } });
			return clientApi(wsClient(ws, frames));
		}
	};
}

const OPEN_ADAPTERS = [
	...(hasUWS ? [{ label: 'production', boot: bootProductionOpen }] : []),
	{ label: 'testing', boot: bootTestingOpen },
	{ label: 'dev', boot: bootDevOpen }
];

// ---------------------------------------------------------------------------
// Scenarios. Each returns a plain, comparable answer.
// ---------------------------------------------------------------------------

const SCENARIOS = [
	{
		name: 'an ungranted topic is refused under an armed gate',
		// Kills: `armed: false` and `hasUserHook: true` at the pre-hook gate on
		// any single surface, and `held: true` at either gate.
		// The hook probe distinguishes a decisive pre-hook gate from a decorative
		// policy call followed by a private inline decision at landing.
		expected: { type: 'subscribe-denied', reason: 'FORBIDDEN', hookEntered: false },
		async run(surface) {
			const c = await surface.client();
			return c.subscribeWithHookProbe('private-room', 1);
		}
	},
	{
		name: 'a topic the server granted on this connection is admitted',
		// Kills: `held: false` / `held: !isNew` drift at the landing, and any
		// mutation that makes the gate deny unconditionally (which the scenario
		// above would otherwise let pass as "still denying").
		expected: { type: 'subscribed', reason: null },
		async run(surface) {
			const c = await surface.client();
			const g = await c.grant('granted-room');
			expect(g.granted, 'the trusted server-side grant must succeed').toBe(true);
			return c.subscribeAnswer('granted-room', 2);
		}
	},
	{
		name: 'the grant is scoped to the connection that received it',
		// Kills: reading membership from anywhere but THIS connection.
		expected: { type: 'subscribe-denied', reason: 'FORBIDDEN' },
		async run(surface) {
			const owner = await surface.client();
			const g = await owner.grant('scoped-room');
			expect(g.granted).toBe(true);
			const other = await surface.client();
			return other.subscribeAnswer('scoped-room', 3);
		}
	},
	{
		name: 'a re-subscribe to a held topic is acked idempotently',
		// Kills: a landing that answers from the pre-await snapshot rather than
		// current membership.
		expected: { type: 'subscribed', reason: null },
		async run(surface) {
			const c = await surface.client();
			expect((await c.grant('twice-room')).granted).toBe(true);
			await c.subscribeAnswer('twice-room', 4);
			return c.subscribeAnswer('twice-room', 5);
		}
	},
	{
		name: 'a batch mixing a granted and an ungranted topic answers each on its own merits',
		// Kills: the batch lane's pre-hook map and landing being neutered
		// independently of the single lane - the asymmetry that started this.
		expected: { granted: 'subscribed', ungranted: 'subscribe-denied' },
		async run(surface) {
			const c = await surface.client();
			expect((await c.grant('batch-ok')).granted).toBe(true);
			c.send({ type: 'subscribe-batch', topics: ['batch-ok', 'batch-no'], ref: 6 });
			return {
				granted: await c.awaitTopic('batch-ok', 6),
				ungranted: await c.awaitTopic('batch-no', 6)
			};
		}
	},
	{
		name: 'a plugin-owned topic reaches its hook and lands only after membership is established',
		expected: { type: 'subscribed', reason: null, hookEntered: true },
		async run(surface) {
			const c = await surface.client();
			return c.subscribeWithHookProbe('__group:policy-lobby', 30);
		}
	},
	{
		name: 'the batch carve-out reaches only the plugin-owned topic hook',
		expected: {
			plugin: { type: 'subscribed', hookEntered: true },
			private: { type: 'subscribe-denied', hookEntered: false }
		},
		async run(surface) {
			const c = await surface.client();
			const result = await c.batchWithHookProbe(['__group:policy-lobby', 'batch-private'], 31);
			return {
				plugin: result['__group:policy-lobby'],
				private: result['batch-private']
			};
		}
	},
	{
		name: 'platform unsubscribe cancels a trusted subscribe parked in its hook await',
		expected: { hookEntered: true, revoked: true, denial: 'FORBIDDEN' },
		async run(surface) {
			const c = await surface.client();
			return c.revokeDelayedGrant('delayed-room');
		}
	},
	{
		name: 'the recover lane refuses history for a topic the gate denies',
		// Kills: `cancelled: false` and `hasResumeHook: false` at the recover
		// site, and any mutation that opens the gap-fill for an ungranted topic.
		// The recover lane was entirely absent from this matrix, which is why
		// those two survived every check the project had.
		expected: { type: 'subscribe-denied', servedHistory: false },
		async run(surface) {
			const c = await surface.client();
			return c.subscribeRecovering('never-granted', 7);
		}
	},
	{
		name: 'the recover lane serves history for a topic the connection holds',
		// The complement, so "refuses everything" cannot pass the scenario above.
		expected: { type: 'subscribed', servedHistory: true },
		async run(surface) {
			const c = await surface.client();
			expect((await c.grant('recover-room')).granted).toBe(true);
			return c.subscribeRecovering('recover-room', 8);
		}
	},
	{
		name: 'the observer lane refuses an ungranted topic and admits a granted one',
		// Kills: `deniesUngrantedObserve(false, ...)`. This lane has NO second
		// line of defence - the gate is the entire answer - and nothing drove it
		// from a client before, so neutering it was invisible.
		expected: { ungranted: 'FORBIDDEN', granted: null },
		async run(surface) {
			const c = await surface.client();
			const ungranted = await c.observe('observer-secret', 20);
			expect((await c.grant('observer-room')).granted).toBe(true);
			const granted = await c.observe('observer-room', 21);
			return { ungranted, granted };
		}
	},
	{
		name: 'an external replay store runs only after the same admission decision',
		expected: {
			denied: { event: 'denied', code: 'FORBIDDEN' },
			admitted: { event: 'msg', data: { topic: 'external-room', since: 0 }, ended: true }
		},
		async run(surface) {
			const c = await surface.client();
			const denied = await c.replay('external-secret', 40);
			expect((await c.grant('external-room')).granted).toBe(true);
			const admitted = await c.replay('external-room', 41);
			return { denied, admitted };
		}
	},
	{
		name: 'an external replay waits for a pending subscribe before invoking its store',
		expected: {
			beforeRelease: 0,
			admitted: { event: 'msg', data: { topic: 'delayed-room', since: 0 }, ended: true },
			afterRelease: 1
		},
		async run(surface) {
			const c = await surface.client();
			expect(await c.startDelayedGrant('delayed-room')).toBe(true);
			c.sendRaw({ type: 'replay', topic: 'delayed-room', since: 0, reqId: 'pending-allow' });
			const beforeRelease = await c.replayStoreCount('pending-allow', 'before');
			expect(await c.releaseDelayedGrant('delayed-room')).toBe(true);
			const admitted = await c.waitForReplay('delayed-room', 'pending-allow');
			const afterRelease = await c.replayStoreCount('pending-allow', 'after');
			return { beforeRelease, admitted, afterRelease };
		}
	},
	{
		name: 'revoking a pending subscribe denies external replay without invoking the store',
		expected: {
			denied: { event: 'denied', code: 'FORBIDDEN' },
			storeCalls: 0
		},
		async run(surface) {
			const c = await surface.client();
			expect(await c.startDelayedGrant('delayed-room')).toBe(true);
			c.sendRaw({ type: 'replay', topic: 'delayed-room', since: 0, reqId: 'pending-revoke' });
			expect(await c.replayStoreCount('pending-revoke', 'before')).toBe(0);
			expect(await c.revokeDelayedOnly('delayed-room')).toBe(true);
			const denied = await c.waitForReplay('delayed-room', 'pending-revoke');
			const storeCalls = await c.replayStoreCount('pending-revoke', 'after');
			return { denied, storeCalls };
		}
	},
	{
		name: 'closing a socket while external replay waits never invokes the store',
		expected: {
			storeCalls: 0
		},
		async run(surface) {
			const c = await surface.client();
			const probe = await surface.client();
			expect(await c.startDelayedGrant('delayed-room')).toBe(true);
			c.sendRaw({ type: 'replay', topic: 'delayed-room', since: 0, reqId: 'pending-close' });
			expect(await probe.replayStoreCount('pending-close', 'before')).toBe(0);
			c.close();
			await new Promise((r) => setTimeout(r, 40));
			expect(await probe.releaseDelayedGrant('delayed-room')).toBe(true);
			await new Promise((r) => setTimeout(r, 40));
			const storeCalls = await probe.replayStoreCount('pending-close', 'after');
			return { storeCalls };
		}
	},
	{
		name: 'an external replay sends its held read while membership holds',
		expected: {
			started: true,
			outcome: { terminal: 'end', code: null, history: 1 },
			result: null
		},
		async run(surface) {
			const c = await surface.client();
			expect((await c.grant('held-room')).granted).toBe(true);
			const started = await c.startHeldReplay('held-room', 'held-allow');
			expect(await c.releaseHeldReplay('held-allow')).toBe(true);
			const outcome = await c.heldReplayOutcome('held-room', 'held-allow');
			return { started, outcome, result: await c.replayResult('held-allow') };
		}
	},
	{
		name: 'a server revocation during the external store read stops its history',
		expected: {
			started: true,
			revoked: true,
			outcome: { terminal: 'denied', code: 'FORBIDDEN', history: 0 },
			result: 'FORBIDDEN'
		},
		async run(surface) {
			const c = await surface.client();
			expect((await c.grant('held-room')).granted).toBe(true);
			const started = await c.startHeldReplay('held-room', 'held-revoke');
			const revoked = await c.revoke('held-room');
			expect(await c.releaseHeldReplay('held-revoke')).toBe(true);
			const outcome = await c.heldReplayOutcome('held-room', 'held-revoke');
			return { started, revoked, outcome, result: await c.replayResult('held-revoke') };
		}
	},
	{
		name: 'a client unsubscribe during the external store read stops its history',
		expected: {
			started: true,
			outcome: { terminal: 'denied', code: 'FORBIDDEN', history: 0 },
			result: 'FORBIDDEN'
		},
		async run(surface) {
			const c = await surface.client();
			expect((await c.grant('held-room')).granted).toBe(true);
			const started = await c.startHeldReplay('held-room', 'held-unsubscribe');
			// Frames on one connection are handled in order, so the unsubscribe has
			// landed before the release below reaches the message hook.
			c.unsubscribeWire('held-room');
			expect(await c.releaseHeldReplay('held-unsubscribe')).toBe(true);
			const outcome = await c.heldReplayOutcome('held-room', 'held-unsubscribe');
			return { started, outcome, result: await c.replayResult('held-unsubscribe') };
		}
	},
	{
		name: 'a revocation followed by a fresh grant during the external store read still stops its history',
		expected: {
			started: true,
			revoked: true,
			regranted: true,
			outcome: { terminal: 'denied', code: 'FORBIDDEN', history: 0 },
			result: 'FORBIDDEN'
		},
		async run(surface) {
			const c = await surface.client();
			expect((await c.grant('held-room')).granted).toBe(true);
			const started = await c.startHeldReplay('held-room', 'held-regrant');
			const revoked = await c.revoke('held-room');
			const regranted = (await c.grant('held-room')).granted;
			expect(await c.releaseHeldReplay('held-regrant')).toBe(true);
			const outcome = await c.heldReplayOutcome('held-room', 'held-regrant');
			return { started, revoked, regranted, outcome, result: await c.replayResult('held-regrant') };
		}
	},
	{
		name: 'closing the socket during the external store read sends nothing and resolves the denial',
		expected: {
			started: true,
			settled: true,
			result: 'FORBIDDEN'
		},
		async run(surface) {
			const c = await surface.client();
			const probe = await surface.client();
			expect((await c.grant('held-room')).granted).toBe(true);
			const started = await c.startHeldReplay('held-room', 'held-close');
			c.close();
			const settled = await probe.heldReplaySettled('held-close');
			expect(await probe.releaseHeldReplay('held-close')).toBe(true);
			return { started, settled, result: await probe.replayResult('held-close') };
		}
	},
	{
		name: 'the cap uses the canonical boundary and exempts an already-held topic',
		// The Set remains real; only its inherited size accessor is shadowed for
		// this disposable socket, so probing a huge size costs nothing.
		//
		// The spread is the point. Probing only 16 and the canonical boundary
		// left the entire range between them byte-identical on all three
		// surfaces, so a PRIVATE cap anywhere in 17..999,999 - the shape a
		// helper in an unscanned module can introduce, which no static rule
		// reliably sees - was invisible. Every sub-canonical size must be
		// admitted; only the canonical boundary denies.
		expected: {
			below: [
				{ denial: null, held: true },
				{ denial: null, held: true },
				{ denial: null, held: true },
				{ denial: null, held: true },
				{ denial: null, held: true },
				{ denial: null, held: true }
			],
			at: { denial: 'RATE_LIMITED', held: false },
			held: { denial: null, held: true }
		},
		async run(surface) {
			const belowResults = [];
			for (const [index, size] of [16, 17, 500, 4096, 32_768, 65_535].entries()) {
				const client = await surface.client();
				belowResults.push(await client.capProbe(`cap-below-${index}`, size));
			}
			const at = await surface.client();
			const atResult = await at.capProbe('cap-at', 65_536);
			const held = await surface.client();
			expect((await held.grant('cap-held')).granted).toBe(true);
			const heldResult = await held.capProbe('cap-held', 65_536);
			return { below: belowResults, at: atResult, held: heldResult };
		}
	},
	{
		name: 'the pre-authorization cap on the wire subscribe lane holds only at the canonical ceiling',
		// `capProbe` above drives platform.subscribe only - 2 of the 5 canonical
		// cap call sites. On the ARMED surfaces the first client-frame site runs
		// BEFORE the authorization check, so it is reachable with an ungranted
		// topic and the REASON is the discriminator: a sub-canonical size must
		// still reach authorization and be refused FORBIDDEN, while the canonical
		// size is refused RATE_LIMITED by the cap before authorization is asked.
		//
		// The canonical row is the positive control. Without it a private ceiling
		// that denied everything would look the same as a cap that never fired.
		// The landing cap sites sit behind authorization and are unreachable in
		// this posture; they are covered by the disarmed differential below.
		expected: [
			'16:FORBIDDEN',
			'17:FORBIDDEN',
			'500:FORBIDDEN',
			'4096:FORBIDDEN',
			'32768:FORBIDDEN',
			'65535:FORBIDDEN',
			'65536:RATE_LIMITED'
		],
		async run(surface) {
			const results = [];
			for (const [index, size] of [16, 17, 500, 4096, 32_768, 65_535, 65_536].entries()) {
				const client = await surface.client();
				expect(await client.capArm(size), `cap-arm ${size} was not acknowledged`).toBe(true);
				const single = await client.subscribeAnswer(`wire-cap-single-${index}`, 700 + index);
				await client.capDisarm();
				results.push(`${size}:${single.reason}`);
			}
			return results;
		}
	},
	{
		name: 'the observer lane applies the configured wire topic alphabet',
		// The ordinary Platform method is called by trusted server code and may
		// accept non-ASCII. Observer mode is different: presence/cursor feed it a
		// client-named snapshot topic, so the default wire alphabet must apply on
		// production, Vite and the published test server alike.
		expected: 'INVALID_TOPIC',
		async run(surface) {
			const c = await surface.client();
			return c.observe('observer-\u202eprivate', 22);
		}
	}
];

/**
 * Run one scenario against every surface and hold both halves of the
 * differential: all surfaces agree, and the agreed answer is the right one.
 * @param {Array<{label: string, boot: () => Promise<any>}>} adapters
 * @param {{run: (surface: any) => Promise<any>, expected: any}} scenario
 * @param {any} firstSurface - booted during setup
 */
async function assertDifferential(adapters, scenario, firstSurface) {
	/** @type {Record<string, any>} */
	const answers = {};
	for (const [index, { label, boot }] of adapters.entries()) {
		const surface = index === 0 ? firstSurface : await boot();
		answers[label] = await scenario.run(surface);
		// Tear down between surfaces so ports and modules do not pile up.
		for (const fn of teardown.reverse()) {
			try { await fn(); } catch { /* already down */ }
		}
		teardown = [];
	}

	const labels = Object.keys(answers);
	expect(labels.length, 'at least two surfaces must run for a differential to mean anything')
		.toBeGreaterThanOrEqual(2);

	// Every surface agrees with the first one. This is the half that catches a
	// single-surface mutation whatever its spelling.
	for (const label of labels.slice(1)) {
		expect(
			answers[label],
			`${label} disagrees with ${labels[0]}: ${JSON.stringify(answers[label])} vs ${JSON.stringify(answers[labels[0]])}`
		).toEqual(answers[labels[0]]);
	}

	// And the agreed answer is the right one, so neutering all three the same
	// way is caught too.
	expect(answers[labels[0]], 'all surfaces agree, but on the wrong answer').toEqual(scenario.expected);
}

// The landing cap sites - the ones a client `subscribe` and `subscribe-batch`
// frame reach AFTER the hook chain, with the topic not yet held. A private
// ceiling in front of the canonical one would refuse a sub-canonical size here
// while every armed suite and every platform-lane probe stayed green.
const OPEN_SCENARIOS = [
	{
		name: 'game recovery excludes the sender while capturing another publication',
		expected: ['server-game'],
		async run(surface) {
			const client = await surface.client();
			return client.gameRecovery('game-resume', 34);
		}
	},
	{
		name: 'a client without a hello receives the subscribed epoch only on numbered sends',
		expected: { seq: 7, matchesEpoch: true, plain: { topic: 'epoch-test', event: 'plain', data: 2 } },
		async run(surface) {
			const client = await surface.client();
			return client.epochProbe('epoch-test', 30);
		}
	},
	{
		name: 'an unheld observer needs base membership with a legacy marked join hook',
		expected: { denial: 'FORBIDDEN', observerJoin: false, actualJoin: true },
		async run(surface) {
			const client = await surface.client();
			const denial = await client.observe('open-observer', 31);
			const observerJoin = await client.hookEntered('open-observer');
			const subscribed = await client.subscribeWithHookProbe('open-member', 32);
			return { denial, observerJoin, actualJoin: subscribed.hookEntered };
		}
	},
	{
		name: 'no private ceiling sits in front of the canonical subscription cap on either wire lane',
		// Below the canonical cap every surface must admit, on the single-topic
		// lane and the batch lane alike. The canonical row is the positive
		// control: without it a probe that never reached a cap site at all would
		// look identical to one that reached it and was correctly admitted.
		expected: [
			'16:subscribed/subscribed',
			'17:subscribed/subscribed',
			'500:subscribed/subscribed',
			'4096:subscribed/subscribed',
			'32768:subscribed/subscribed',
			'65535:subscribed/subscribed',
			'65536:subscribe-denied/subscribe-denied'
		],
		async run(surface) {
			const results = [];
			for (const [index, size] of [16, 17, 500, 4096, 32_768, 65_535, 65_536].entries()) {
				const client = await surface.client();
				expect(await client.capArm(size), `cap-arm ${size} was not acknowledged`).toBe(true);
				const batchTopic = `open-cap-batch-${index}`;
				const single = await client.subscribeAnswer(`open-cap-single-${index}`, 900 + index);
				await client.capArm(size); // the topic that was just added counts
				const batch = await client.batchWithHookProbe([batchTopic], 950 + index);
				await client.capDisarm();
				results.push(`${size}:${single.type}/${batch[batchTopic].type}`);
			}
			return results;
		}
	}
];

function differentialScenarios(adapters, scenarios) {
	// Production runs first when available. A cold fixture build and import
	// can outlive a scenario's deadline, letting its eventual teardown close
	// the next scenario's sockets. Start each fresh server on the same setup
	// budget as the other real-runtime suites.
	let firstSurface;
	beforeEach(async () => {
		firstSurface = await adapters[0].boot();
	}, 400000);

	for (const scenario of scenarios) {
		it(scenario.name, () => assertDifferential(adapters, scenario, firstSurface), 60000);
	}
}

describe('the three socket surfaces answer identically with the wire gate disarmed', () => {
	differentialScenarios(OPEN_ADAPTERS, OPEN_SCENARIOS);
});

describe('the three socket surfaces answer identically', () => {
	differentialScenarios(ADAPTERS, SCENARIOS);
});

// Guard for the harness. Without the native binding this suite silently
// becomes a testing-vs-dev comparison and stops covering the runtime that
// actually ships. An assertion MESSAGE cannot say so, because vitest never
// prints it on a pass - the check would report green while production was
// absent, under a name asserting the opposite. A conditional skip is
// visible in the reporter; a passing test is not.
const itProd = hasUWS ? it : it.skip;
itProd('runs production, not just the two in-process surfaces', () => {
	expect(
		ADAPTERS.map((a) => a.label),
		'production must be in the matrix when uWS is loadable'
	).toContain('production');
});
