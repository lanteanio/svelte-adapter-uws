import { emitOperationalEvent } from '../diagnostic.js';
import { hasAuthorizingSubscribeHook } from './subscribe-policy.js';
import { hasAnyPrefixSubscribeGate } from './ws-symbols.js';

// Each notice once per process. The dev plugin can load this module more than
// once, so the marks live on globalThis. Worker threads have their own global
// object and share the flags their primary handed them instead.
const NOTICED = Symbol.for('adapter-uws.open-subscribe-noticed');
const UNGRANTED = Symbol.for('adapter-uws.ungranted-subscribe-noticed');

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
		message: 'A client subscription was refused because the handler exports upgrade and nothing granted the topic. Grant it with platform.subscribe(ws, topic), or check access in subscribeBatch if present or in subscribe. Only if every topic is public, set authorizeWireSubscribe to false in the adapter websocket options and in uws().',
		attributes: {}
	});
}
