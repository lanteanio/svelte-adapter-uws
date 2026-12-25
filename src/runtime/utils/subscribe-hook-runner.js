// Runs the application's subscription hooks and reads what they answer, for
// every server surface. A gate that cannot read its answer stays closed.

import { WS_PLATFORM, followHook, hookRuns, subscribeHookPlatform } from './ws-symbols.js';
import {
	reportSubscribeBatchHookError,
	reportSubscribeBatchResultError,
	reportSubscribeHookError,
	reportUnreadableSubscribeAnswer
} from './hook-failure-diagnostic.js';

const VERDICTS = 'Return false or a reason string to refuse, and true, null or undefined to allow.';

/** @param {unknown} value */
function kindOf(value) {
	if (Array.isArray(value)) return 'an array';
	return (typeof value === 'object' ? 'an ' : 'a ') + typeof value;
}

/** Also true for a plain object of another realm, such as a test runner's. @param {unknown} value */
function isPlainObject(value) {
	if (typeof value !== 'object') return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * @param {unknown} answer
 * @returns {string | null | undefined} the denial reason, `null` to allow, `undefined` when the answer is neither
 */
function readVerdict(answer) {
	if (answer === undefined || answer === null || answer === true) return null;
	if (answer === false) return 'FORBIDDEN';
	return typeof answer === 'string' ? answer : undefined;
}

/**
 * Deny every topic. Null-prototype: the keys are client-supplied topic names,
 * and on a normal object `__proto__` stores nothing while `toString` reads back
 * as a denial nobody made.
 *
 * @param {string[]} topics
 * @returns {Record<string, string>}
 */
function denyAll(topics) {
	const denials = Object.create(null);
	for (const topic of topics) denials[topic] = 'INTERNAL_ERROR';
	return denials;
}

/**
 * Run `subscribe` for one topic. A hook that throws, rejects or answers with
 * anything but `false`, a string, `true`, `null` or `undefined` denies with
 * `INTERNAL_ERROR`, so a client can tell the fault from a refusal.
 *
 * @param {any} receiver the handler module, the hook's `this`
 * @param {any} hooks the frame's own reading, see readSubscribeHooks
 * @param {any} ws
 * @param {string} topic
 * @param {string} wireTopic
 * @param {true | undefined} authorizationOnly
 * @returns {Promise<string | null>} the denial reason, or `null` to allow
 */
export async function runSubscribeHook(receiver, hooks, ws, topic, wireTopic, authorizationOnly) {
	const hook = hooks.subscribe;
	if (!hook) return null;
	try {
		const ctx = { platform: subscribeHookPlatform(ws, ws.getUserData()[WS_PLATFORM], wireTopic), wireTopic, authorizationOnly };
		const answer = await (hookRuns.storage === null || authorizationOnly
			? hook.call(receiver, ws, topic, ctx)
			: followHook(ws, [topic], [wireTopic], () => hook.call(receiver, ws, topic, ctx)));
		const verdict = readVerdict(answer);
		if (verdict !== undefined) return verdict;
		reportUnreadableSubscribeAnswer('subscribe', hook, `It returned ${kindOf(answer)}. ${VERDICTS}`);
	} catch (err) {
		reportSubscribeHookError(err);
	}
	return 'INTERNAL_ERROR';
}

/**
 * Run `subscribeBatch` once for a whole batch. Its answer is a plain object
 * with a verdict for each topic, read as `subscribe` answers are; a topic it
 * leaves out is allowed, and so is every topic when it returns nothing. Any
 * other answer denies the whole batch, exactly like a throw.
 *
 * @param {any} receiver
 * @param {any} hooks
 * @param {any} ws
 * @param {string[]} topics
 * @param {string[] | undefined} wireTopics
 * @param {true | undefined} authorizationOnly
 * @returns {Promise<Record<string, string> | null>} the denied topics with their
 *   reasons, or `null` when there is no batch hook to ask
 */
export async function runSubscribeBatchHook(receiver, hooks, ws, topics, wireTopics, authorizationOnly) {
	const hook = hooks.subscribeBatch;
	if (!hook) return null;
	let answer;
	try {
		const ctx = { platform: subscribeHookPlatform(ws, ws.getUserData()[WS_PLATFORM], wireTopics ?? topics), wireTopics, authorizationOnly };
		// A copy, because a hook may empty the array it is given before it fails.
		answer = await (hookRuns.storage === null || authorizationOnly
			? hook.call(receiver, ws, topics.slice(), ctx)
			: followHook(ws, topics, wireTopics ?? topics, () => hook.call(receiver, ws, topics.slice(), ctx)));
	} catch (err) {
		reportSubscribeBatchHookError(err);
		return denyAll(topics);
	}
	const denials = Object.create(null);
	if (answer === undefined || answer === null) return denials;
	// Reading the answer can throw too: a getter, a Proxy, a lazy database row.
	// An escape would leave the caller's pending subscribe entries unsettled.
	try {
		if (!isPlainObject(answer)) {
			reportUnreadableSubscribeAnswer('subscribeBatch', hook, `It returned ${kindOf(answer)}. Return a plain object with a verdict for each topic to refuse, or nothing to allow them all.`);
			return denyAll(topics);
		}
		for (const [topic, value] of Object.entries(answer)) {
			const verdict = readVerdict(value);
			if (verdict === undefined) reportUnreadableSubscribeAnswer('subscribeBatch', hook, `One topic was given ${kindOf(value)}. ${VERDICTS}`);
			if (verdict !== null) denials[topic] = verdict ?? 'INTERNAL_ERROR';
		}
	} catch (err) {
		reportSubscribeBatchResultError(err);
		return denyAll(topics);
	}
	return denials;
}
