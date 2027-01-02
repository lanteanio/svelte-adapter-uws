/**
 * Broadcast groups plugin for svelte-adapter-uws.
 *
 * Named groups with explicit membership, roles, metadata, and lifecycle
 * hooks. Like topics but with access control - you decide who can join,
 * who can publish, and what happens when the group fills up or closes.
 *
 * Zero impact on the adapter core - this module only uses the tracked
 * subscribe/unsubscribe helpers (native membership plus the subscription
 * registry the binary publish walk delivers by), platform.publish(), and
 * platform.send().
 *
 * MULTI-TENANT NOTE
 * Group state is keyed by the group name verbatim. In a single-process
 * deployment with multiple tenants, two tenants creating a group with
 * the same name (`'admins'`, `'staff'`) collide on the SAME state.
 * Apps must namespace group names with a tenant scope:
 *
 *     createGroup('org-' + tenantId + ':admins', { ... })
 *
 * Same recommendation for `presence`, `replay`, and `cursor` plugins.
 *
 * @module svelte-adapter-uws/plugins/groups
 */

import { trackedSubscribe, trackedUnsubscribe, isSubscriptionSettled, joinsForPage, subscribeHookPlatform, markSideEffectHooks, registerPluginOwnedPrefix } from '../../runtime/utils/ws-symbols.js';
import { esc } from '../../runtime/utils/topic.js';
import { envelopeData } from '../../runtime/utils/epoch.js';
import { emitOperationalEvent, diagnosticError } from '../../runtime/diagnostic.js';
import { containRejection } from '../../runtime/utils/callback-result.js';
import { ADAPTER_ERROR_IDS } from '../../runtime/error-registry.js';
import { privateValueMetadata } from '../../runtime/utils/observability-privacy.js';
import { describeKind } from '../_shared/value-kind.js';
import { readPluginOptions } from '../_shared/options.js';
import { createSnapshotRateLimit } from '../_shared/snapshot-rate-limit.js';

/** The keys createGroup reads; anything else draws one unknown-key warning. */
const GROUP_OPTION_KEYS = new Set(['maxMembers', 'meta', 'onJoin', 'onLeave', 'onFull', 'onClose']);

const TOPIC_PREFIX = '__group:';

// A group is joined by the client subscribing to `__group:<name>`, and the only
// thing that authorizes that is this plugin's own subscribe hook below. Marking
// that hook a side effect stops it disarming the grant gate for every other
// topic; declaring the prefix is the other half, so the gate does not refuse
// the group's own channel before the hook it defers to has run. The hook still
// decides, and still refuses an admission-denied, full, or closed group. The
// system-topic guard consults the same prefix registry; landing still requires
// join() to have established tracked membership, so other __group:* spellings
// do not inherit access.
registerPluginOwnedPrefix(TOPIC_PREFIX);

/**
 * @typedef {'member' | 'admin' | 'viewer'} GroupRole
 */

/**
 * @typedef {Object} GroupOptions
 * @property {number} [maxMembers=1_000_000] - Maximum members allowed.
 *   When the group is full, `join()` returns `false` and calls `onFull`.
 *   Pass `Infinity` to disable the cap (not recommended at uWS scale).
 * @property {Record<string, any>} [meta] - Initial group metadata (shallow-copied).
 * @property {(ws: any, role: GroupRole) => GroupRole | false | void} [onJoin] -
 *   Synchronous admission hook. Return false to reject, a role to override the
 *   requested role, or undefined to accept it unchanged. Runs before any
 *   membership, broadcast, or roster side effect.
 * @property {(ws: any, role: GroupRole) => void} [onLeave] - Called after a member leaves.
 * @property {(ws: any, role: GroupRole) => void} [onFull] - Called when a join is rejected
 *   because the group is full.
 * @property {() => void} [onClose] - Called when the group is closed.
 */

/**
 * @typedef {Object} GroupMember
 * @property {any} ws - The WebSocket connection.
 * @property {GroupRole} role - The member's role.
 */

/**
 * @typedef {Object} Group
 * @property {string} name - The group name (read-only).
 * @property {number} maxMembers - The resolved member cap (read-only).
 * @property {Record<string, any>} meta - Group metadata (get/set).
 * @property {(ws: any, platform: import('../../index.js').Platform, role?: GroupRole) => boolean} join -
 *   Add a member. Returns `true` on success, `false` if full or closed.
 * @property {(ws: any, platform: import('../../index.js').Platform) => void} leave -
 *   Remove a member.
 * @property {(platform: import('../../index.js').Platform, event: string, data?: any, role?: GroupRole) => void} publish -
 *   Broadcast to all members, or filter by role.
 * @property {(platform: import('../../index.js').Platform, ws: any, event: string, data?: any) => void} send -
 *   Send to a single member (validates membership).
 * @property {() => GroupMember[]} members - List all members with roles.
 * @property {() => number} count - Current member count.
 * @property {(ws: any) => boolean} has - Check if a ws is a member.
 * @property {(platform: import('../../index.js').Platform) => void} close -
 *   Dissolve the group, notify all members, and clean up.
 * @property {{ subscribe: Function, unsubscribe: Function, close: Function }} hooks -
 *   Ready-made WebSocket hooks. subscribe intercepts the internal
 *   __group:{name} topic and calls join() to gate access. unsubscribe
 *   calls leave() when the client unsubscribes. close calls leave().
 */

/**
 * Create a broadcast group.
 *
 * @param {string} name - Unique group name.
 * @param {GroupOptions} [options]
 * @returns {Group}
 *
 * @example
 * ```js
 * // src/lib/server/lobby.js
 * import { createGroup } from 'svelte-adapter-uws/plugins/groups';
 *
 * export const lobby = createGroup('lobby', {
 *   maxMembers: 50,
 *   meta: { game: 'chess' },
 *   onFull: (ws) => {
 *     // send "lobby full" message to rejected client
 *   }
 * });
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js - ready-made admission + membership wiring
 * import { lobby } from '#lib/server/lobby.js';
 *
 * export const { subscribe, unsubscribe, close } = lobby.hooks;
 * ```
 */
export function createGroup(name, options = {}) {
	if (!name || typeof name !== 'string') {
		throw new Error('group: name must be a non-empty string');
	}
	// null means "not set" for every option, as in the adapter's own config.
	options = readPluginOptions(options, {
		factory: 'createGroup',
		types: 'GroupOptions in svelte-adapter-uws/plugins/groups',
		known: GROUP_OPTION_KEYS
	});

	// Membership is a Map keyed by the socket, and every join broadcasts to
	// everyone already in it, so an unbounded group is both a memory site and a
	// fan-out multiplier. The default matches the rest of the plugin caps:
	// 1,000,000 is the connection ceiling of the process, so it cannot bite a
	// real group, but it still stops entries piling up past it when an app wires
	// `subscribe` without `close` and departed sockets never leave. `Infinity`
	// stays available as an explicit opt-out.
	const maxMembers = options.maxMembers ?? 1_000_000;
	const onJoin = options.onJoin ?? null;
	const onLeave = options.onLeave ?? null;
	const onFull = options.onFull ?? null;
	const onClose = options.onClose ?? null;

	if (typeof maxMembers !== 'number' || (!Number.isFinite(maxMembers) && maxMembers !== Infinity) || maxMembers < 1) {
		throw new Error('group: maxMembers must be a positive number or Infinity');
	}
	if (onJoin != null && typeof onJoin !== 'function') {
		throw new Error('group: onJoin must be a function');
	}
	if (onLeave != null && typeof onLeave !== 'function') {
		throw new Error('group: onLeave must be a function');
	}
	if (onFull != null && typeof onFull !== 'function') {
		throw new Error('group: onFull must be a function');
	}
	if (onClose != null && typeof onClose !== 'function') {
		throw new Error('group: onClose must be a function');
	}
	// meta is copied with a spread, which turns a string into indexed
	// characters and an array into index keys, drops any other non-object
	// without a word, and flattens a class instance (a Map, a Date) to its own
	// enumerable fields. Only a plain object copies as written.
	const meta = options.meta;
	const metaProto = meta !== null && typeof meta === 'object' ? Object.getPrototypeOf(meta) : undefined;
	if (meta !== undefined && metaProto !== Object.prototype && metaProto !== null) {
		throw new Error(`group: meta must be a plain object - got ${describeKind(meta)}`);
	}

	const VALID_ROLES = new Set(['member', 'admin', 'viewer']);
	const internalTopic = TOPIC_PREFIX + name;

	/** @type {Map<any, { role: GroupRole }>} */
	const members = new Map();

	let metadata = meta ? { ...meta } : {};
	let closed = false;

	// A subscribe is answered with the whole member list, and a join and a leave
	// go to every member. A page that repeats them waits its turn.
	const turns = createSnapshotRateLimit('group');

	/** Build a members list for broadcasting. */
	function membersList() {
		const list = [];
		for (const [, entry] of members) {
			list.push({ role: entry.role });
		}
		return list;
	}

	/** Answer a page's subscribe: `undefined` for a member, `false` when refused. */
	function admit(ws, platform) {
		// A store mounted again starts with an empty list.
		if (members.has(ws)) platform.send(ws, internalTopic, 'members', membersList());
		if (grp.join(ws, subscribeHookPlatform(ws, platform, internalTopic))) return;
		turns.unserved(ws, name);
		return false;
	}

	/** @type {Group} */
	const grp = {
		get name() { return name; },

		get maxMembers() { return maxMembers; },

		get meta() { return metadata; },
		set meta(val) { metadata = val; },

		join(ws, platform, role) {
			if (closed) return false;
			// A repeated join changes nothing for the page. For server code it makes
			// the membership the server's, and another role replaces the old one.
			const held = members.get(ws);
			if (held && joinsForPage(ws, platform, internalTopic)) return true;
			if (held && (role === undefined || role === held.role)) {
				trackedSubscribe(ws, internalTopic, platform);
				return true;
			}
			if (role === undefined) role = 'member';
			if (!VALID_ROLES.has(role)) {
				throw new Error(`group: invalid role (${describeKind(role)})`);
			}
			// Callers often wait before they join. Whoever left meanwhile never came:
			// no policy decides about them and nobody hears of them.
			if (isSubscriptionSettled(ws)) return false;

			if (!held && members.size >= maxMembers) {
				if (onFull) containRejection(onFull(ws, role), 'group onFull');
				return false;
			}

			// Admission comes before EVERY membership side effect. The README has
			// always documented onJoin as the policy decision, but it used to run
			// after members.set(), the join broadcast, trackedSubscribe(), and the
			// full roster send. A thrown authorization error therefore told the
			// client INTERNAL_ERROR while leaving it subscribed with the roster it
			// was meant to be denied. Undefined preserves the historical callback
			// style (accept the requested role); false rejects cleanly; a returned
			// role lets the policy assign privileges.
			if (onJoin) {
				const decision = onJoin(ws, role);
				if (decision === false) return false;
				if (VALID_ROLES.has(decision)) {
					role = decision;
				} else if (typeof decision === 'string') {
					// Strings are unambiguously attempts to select a role, so a typo
					// must be loud rather than silently granting the requested role.
					throw new Error(`group: onJoin returned invalid role (${describeKind(decision)})`);
				} else if (decision && typeof decision.then === 'function') {
					// join() is synchronous. Treating a Promise as an incidental return
					// would install membership before async authorization resolved. The
					// callback has already created the Promise, so observe a later reject
					// rather than turning this fail-closed configuration error into an
					// unhandled rejection that can terminate the worker.
					containRejection(decision, (err) => {
						emitOperationalEvent({
							source: 'svelte-adapter-uws',
							component: 'plugins.groups',
							event: 'group.async-on-join.rejected',
							severity: 'error',
							dataClass: 'application',
							message: 'An async group onJoin hook rejected after the join was refused.',
							attributes: {
								errorId: ADAPTER_ERROR_IDS.GROUP_ASYNC_ON_JOIN,
								group: privateValueMetadata(name, 'group'),
								error: diagnosticError(err)
							}
						});
					});
					throw new Error('group: onJoin must be synchronous');
				}
				// Preserve existing lifecycle callbacks such as
				// `onJoin: () => calls.push(...)`, whose incidental numeric return was
				// historically ignored. Only false and role strings are decisions.
			}

			// Re-check after onJoin in case the hook closed the group, filled it,
			// or mutated membership re-entrantly.
			if (closed) return false;
			if (members.get(ws) !== held) return members.has(ws);
			if (held) {
				trackedSubscribe(ws, internalTopic, platform);
				if (held.role === role) return true;
				// The place in the group stays taken, so only the other members'
				// lists learn of the change, as a leave and a join.
				const count = members.size, was = held.role;
				held.role = role;
				platform.publish(internalTopic, 'leave', { role: was, count }, { seq: false });
				platform.publish(internalTopic, 'join', { role, count }, { seq: false });
				return true;
			}
			if (members.size >= maxMembers) {
				if (onFull) containRejection(onFull(ws, role), 'group onFull');
				return false;
			}

			const memberEntry = { role };
			members.set(ws, memberEntry);

			// Publish join BEFORE subscribing so joiner doesn't see own join
			// `seq: false`: membership notifications are per-worker roster events with
			// no monotonic promise; see the cluster sequence guard.
			try {
				platform.publish(internalTopic, 'join', { role, count: members.size }, { seq: false });
			} catch (err) {
				if (members.get(ws) === memberEntry) members.delete(ws);
				throw err;
			}

			if (closed || members.get(ws) !== memberEntry) return false;

			// Tracked: membership joins the subscription registry so a future
			// binary wire path delivers to members. It is refused at the topic
			// limit of a connection, or when the socket closed during the
			// publish. The others heard of the join, so they hear of its end.
			if (!trackedSubscribe(ws, internalTopic, platform)) {
				if (members.get(ws) === memberEntry) {
					members.delete(ws);
					platform.publish(internalTopic, 'leave', { role, count: members.size }, { seq: false });
				}
				return false;
			}

			if (closed || members.get(ws) !== memberEntry) {
				trackedUnsubscribe(ws, internalTopic);
				return false;
			}

			// Send current member list to the joiner
			platform.send(ws, internalTopic, 'members', membersList());

			return true;
		},

		leave(ws, platform) {
			turns.cancel(ws, name);
			const entry = members.get(ws);
			if (!entry) return;

			members.delete(ws);
			trackedUnsubscribe(ws, internalTopic);

			platform.publish(internalTopic, 'leave', { role: entry.role, count: members.size }, { seq: false });

			if (onLeave) containRejection(onLeave(ws, entry.role), 'group onLeave');
		},

		publish(platform, event, data, role) {
			if (closed) return;

			if (role == null) {
				// Broadcast to all members via the internal topic
				platform.publish(internalTopic, event, data, { seq: false });
				return;
			}

			// Filtered by role: validate frame names & payload serialization once up
			// front (so serialization or platform errors propagate rather than being
			// swallowed), then isolate per-socket send failures so one closed or
			// throwing socket never aborts delivery to remaining members.
			if (!platform || typeof platform.send !== 'function') {
				throw new TypeError('group: platform.send must be a function');
			}
			esc(internalTopic);
			if (typeof event !== 'string') {
				throw new TypeError('group: event must be a string');
			}
			esc(event);
			const serializedData = envelopeData(data);
			const payload = data !== null && typeof data === 'object'
				? JSON.parse(serializedData)
				: data;
			const targets = [];
			for (const [ws, entry] of members) {
				if (entry.role === role) targets.push(ws);
			}
			for (let i = 0; i < targets.length; i++) {
				if (closed) break;
				const ws = targets[i];
				const current = members.get(ws);
				if (!current || current.role !== role) continue;
				try {
					platform.send(ws, internalTopic, event, payload);
				} catch {
					// Isolate per-socket send failure so other matching members still receive the broadcast.
				}
			}
		},

		send(platform, ws, event, data) {
			if (!members.has(ws)) {
				throw new Error('group: ws is not a member');
			}
			platform.send(ws, internalTopic, event, data);
		},

		members() {
			const result = [];
			for (const [ws, entry] of members) {
				result.push({ ws, role: entry.role });
			}
			return result;
		},

		count() {
			return members.size;
		},

		has(ws) {
			return members.has(ws);
		},

		close(platform) {
			if (closed) return;
			closed = true;

			platform.publish(internalTopic, 'close', null, { seq: false });

			for (const [ws] of members) {
				trackedUnsubscribe(ws, internalTopic);
			}

			members.clear();
			turns.clear();
			if (onClose) containRejection(onClose(), 'group onClose');
		},

		// This subscribe hook decides for exactly one topic - the group's own
		// `__group:` channel - and returns undefined for every other topic an
		// app has. The server-grant gate, though, steps aside for the WHOLE
		// connection as soon as an app exports a subscribe hook, and the
		// documented wiring re-exports this one. So arming
		// `authorizeWireSubscribe` and following this plugin's README used to
		// produce no enforcement on any app topic: a client could name any
		// topic and be subscribed. Marking it keeps the gate armed while the
		// hook still runs and its `false` still denies - the mark is read only
		// when deciding whether the APP took over authorization, never when
		// honouring a denial. An app that wraps this hook in its own function
		// is not marked, and the gate steps aside as documented.
		hooks: markSideEffectHooks({
			subscribe(ws, topic, { platform }) {
				if (topic !== internalTopic) return;
				const wait = turns.request(ws, name);
				if (wait === null) return admit(ws, platform);
				// A member whose request was replaced or dropped is still a member.
				const decide = (refused) => refused === null ? admit(ws, platform) : members.has(ws) ? undefined : refused;
				return typeof wait === 'string' ? decide(wait) : wait.then(decide);
			},
			unsubscribe(ws, topic, { platform }) {
				if (topic === internalTopic) {
					grp.leave(ws, platform);
				}
			},
			close(ws, { platform }) {
				grp.leave(ws, platform);
			}
		}, ['subscribe'])
	};

	return grp;
}
