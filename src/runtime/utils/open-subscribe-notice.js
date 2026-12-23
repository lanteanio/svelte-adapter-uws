import { emitOperationalEvent } from '../diagnostic.js';
import { setTimer } from '../runtime.js';
import { hasAuthorizingSubscribeHook } from './subscribe-policy.js';
import { hasAnyPrefixSubscribeGate, leftWhilePending, observableSubscriptions, watchTopicGivenUp } from './ws-symbols.js';

// Each notice once per process. The dev plugin can load this module more than
// once, so the marks live on globalThis. Worker threads have their own global
// object and share the flags their primary handed them instead.
const NOTICED = Symbol.for('adapter-uws.open-subscribe-noticed');
const UNGRANTED = Symbol.for('adapter-uws.ungranted-subscribe-noticed');
const UNHELD = Symbol.for('adapter-uws.unheld-snapshot-noticed');

// Connections that were refused a subscription, and whether a check is waiting.
const refused = new WeakSet();
let checking = false;

/** @param {symbol} mark @param {number} slot @param {Int32Array | null | undefined} shared */
function claim(mark, slot, shared) {
	if (shared) return Atomics.compareExchange(shared, slot, 0, 1) === 0;
	const globals = /** @type {any} */ (globalThis);
	if (globals[mark]) return false;
	globals[mark] = true;
	return true;
}

/**
 * Say once that nothing decides which topics a client may subscribe to. Call
 * it after the application's init, which may still arm the authorization.
 *
 * @param {object} input
 * @param {any} input.handlers the application's WebSocket module
 * @param {boolean} input.armed wire-subscribe authorization is on
 * @param {boolean} input.stated `authorizeWireSubscribe` was set to any value, `false` included
 * @param {Int32Array | null} [input.shared] the flag shared by this process's worker threads
 * @returns {boolean} whether this call reported it
 */
export function noticeOpenSubscribe({ handlers, armed, stated, shared }) {
	if (armed || stated || typeof handlers?.upgrade === 'function' || hasAnyPrefixSubscribeGate()) return false;
	// A plugin hook that only keeps its own records decides nothing, and a
	// marked plugin subscribeBatch masks an exported subscribe hook.
	if (hasAuthorizingSubscribeHook(handlers)) return false;
	if (!claim(NOTICED, 0, shared)) return false;
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.subscription',
		event: 'runtime.subscription.open',
		severity: 'warn',
		dataClass: 'operational',
		message: 'Any client can subscribe to any topic. Check access in subscribeBatch if present, or in subscribe. To require a server grant for each topic, set websocket.authorizeWireSubscribe to "strict". Set it to false to declare public access.',
		attributes: {}
	});
	return true;
}

/**
 * Say once what to do about a client subscription refused for lack of a grant.
 * An application that armed the authorization expects these. Otherwise only the
 * upgrade default can have refused it.
 *
 * @param {boolean} armed wire-subscribe authorization is on
 * @param {Int32Array | null} [shared] the flags shared by this process's worker threads
 */
export function noticeUngrantedSubscribe(armed, shared) {
	if (armed || !claim(UNGRANTED, 2, shared)) return;
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.subscription',
		event: 'runtime.subscription.ungranted',
		severity: 'warn',
		dataClass: 'operational',
		message: 'A client subscription was refused because the handler exports upgrade and nothing granted the topic. Grant it with platform.subscribe(ws, topic), or check access in subscribeBatch if present or in subscribe. Only if every topic is public, set websocket.authorizeWireSubscribe to false.',
		attributes: {}
	});
}

/** Remember that a client was told no, so an empty page of it needs no explanation. @param {any} ws */
export function noteRefusedSubscribe(ws) {
	refused.add(ws);
}

/**
 * Say once why a page that only watches a topic stays empty: its connection
 * asked for a snapshot without holding the topic. A page that reads the topic
 * can ask before its own subscribe is settled, so the answer waits a second. A
 * page that left the topic in that second, or while its request was waiting, did
 * read it. So did one that unsubscribed before its subscribe was sent.
 *
 * @param {any} ws
 * @param {string} topic
 * @param {boolean} armed wire-subscribe authorization is on
 * @param {Int32Array | null} [shared] the flags shared by this process's worker threads
 */
export function noticeUnheldSnapshot(ws, topic, armed, shared) {
	if (armed || checking || (shared ? Atomics.load(shared, 3) !== 0 : /** @type {any} */ (globalThis)[UNHELD])) return;
	if (leftWhilePending(ws, topic)) return;
	const givenUp = watchTopicGivenUp(ws, topic);
	if (givenUp === null) return;
	checking = true;
	setTimer(() => {
		checking = false;
		if (givenUp()) return;
		// Absent while a subscribe of the topic is pending and on a closed socket.
		const held = observableSubscriptions(ws, topic);
		if (!held || held.has(topic) || refused.has(ws) || !claim(UNHELD, 3, shared)) return;
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.subscription',
			event: 'runtime.subscription.snapshot-unheld',
			severity: 'warn',
			dataClass: 'operational',
			message: 'A client asked for the snapshot of a topic its connection does not hold, such as the people or the cursors of a room, and was refused. Its page stays empty. Read the topic on that page with on(topic), or grant it on the server with platform.subscribe(ws, topic).',
			attributes: {}
		});
	}, 1000)?.unref?.();
}
