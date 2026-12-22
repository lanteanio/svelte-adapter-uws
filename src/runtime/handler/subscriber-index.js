import { ADD_VALIDATED_TOPIC, LogicalSubscriptionSet } from '../utils/subscription-topics.js';

const SUBSCRIPTIONS_SLOT = /* @__PURE__ */ Symbol.for('adapter-uws.ws.subscriptions');
const REGISTRY_STATES_SLOT = /* @__PURE__ */ Symbol.for('adapter-uws.subscription-registry-states');
const REGISTRY_SETTLED_STATE = 2;

// A topic maps to its members. One member is the common case (a topic per user,
// a page nobody else has open), and a route change joins and leaves such a
// topic, so it maps to the socket's own one-element list, which every topic
// that socket holds alone shares. A second member turns the entry into a Room.
//
// A fan-out may run application code that removes and re-adds a membership.
// Iterating the live Set would visit that socket again. Reuse an immutable
// snapshot until membership changes, then drop it immediately. Callers still
// check the live membership on each socket before delivering. The shared
// one-element list never changes, so it needs no snapshot.
class Room {
	/** @param {any} a @param {any} b */
	constructor(a, b) {
		const set = new Set();
		set.add(a);
		set.add(b);
		this.set = set;
		this.snapshot = null;
	}

	read() {
		return this.snapshot ??= [...this.set];
	}
}

const empty = /* @__PURE__ */ Object.freeze([]);

/**
 * Index logical subscriptions, including tracked plugin joins made through
 * another copy of the adapter. The underlying Set is shared across copies.
 * @param {Set<any>} connections
 */
export function createSubscriberIndex(connections) {
	const setAdd = Set.prototype.add;
	const setDelete = Set.prototype.delete;
	/** @type {Map<string, Room | any[]>} */
	const rooms = new Map();
	const registries = new WeakMap();
	let attached = 0;

	function join(topic, alone) {
		const room = rooms.get(topic);
		if (room === undefined) {
			rooms.set(topic, alone);
		} else if (!Array.isArray(room)) {
			room.set.add(alone[0]);
			room.snapshot = null;
		} else if (room !== alone) {
			rooms.set(topic, new Room(room[0], alone[0]));
		}
	}

	function leave(topic, alone) {
		const room = rooms.get(topic);
		if (room === alone) {
			rooms.delete(topic);
		} else if (room !== undefined && !Array.isArray(room) && room.set.delete(alone[0])) {
			room.snapshot = null;
			if (room.set.size === 0) rooms.delete(topic);
		}
	}

	class Memberships extends LogicalSubscriptionSet {
		/** The one-element list of this socket while it is attached. */
		#alone = null;

		static attach(ws, subscriptions) {
			if (registries.has(ws)) return;
			const alone = subscriptions.#alone = [ws];
			registries.set(ws, subscriptions);
			attached++;
			for (const topic of subscriptions) join(topic, alone);
		}

		static detach(ws) {
			const subscriptions = registries.get(ws);
			if (!subscriptions) return;
			const alone = subscriptions.#alone;
			subscriptions.#alone = null;
			registries.delete(ws);
			attached--;
			for (const topic of Set.prototype.values.call(subscriptions)) leave(topic, alone);
		}

		add(topic) {
			const size = this.size;
			super.add(topic);
			const alone = this.#alone;
			if (alone !== null && this.size !== size) join(topic, alone);
			return this;
		}

		[ADD_VALIDATED_TOPIC](topic) {
			const size = this.size;
			setAdd.call(this, topic);
			if (this.size === size) return false;
			const alone = this.#alone;
			if (alone !== null) join(topic, alone);
			return true;
		}

		delete(topic) {
			if (!setDelete.call(this, topic)) return false;
			const alone = this.#alone;
			if (alone !== null) leave(topic, alone);
			return true;
		}

		clear() {
			const alone = this.#alone;
			if (alone !== null) {
				for (const topic of this) leave(topic, alone);
			}
			super.clear();
		}
	}

	return {
		createRegistry() { return new Memberships(); },

		// Wait for successful setup. Detach leaves the close hook's subscription
		// snapshot intact while making any later mutations inert for the index.
		attach: Memberships.attach,
		detach: Memberships.detach,

		// A partial index cannot answer for foreign connection registries.
		// Retain the full walk for hosts supplying their own socket collection.
		members(topic) {
			if (attached !== connections.size) return connections;
			const room = rooms.get(topic);
			if (room === undefined) return empty;
			return Array.isArray(room) ? room : room.read();
		},

		/**
		 * Iterable of local candidate sockets for an authorized publish on
		 * `nativeTopic`. Iterates the room-indexed `logicalTopic` subscribers in
		 * O(room_size) and only falls back to scanning unvisited `connections` if
		 * fewer indexed sockets are natively subscribed than `app.numSubscribers`
		 * reports (for example when a socket called raw `ws.subscribe`).
		 * @param {{ numSubscribers: (topic: string) => number }} app
		 * @param {string} nativeTopic
		 * @param {string} [logicalTopic]
		 */
		candidates(app, nativeTopic, logicalTopic = nativeTopic) {
			if (attached !== connections.size) return connections;
			const initial = rooms.get(logicalTopic);
			if (initial === undefined) return connections;
			return {
				[Symbol.iterator]() {
					if (attached !== connections.size) return connections[Symbol.iterator]();
					const room = rooms.get(logicalTopic);
					if (room === undefined) return connections[Symbol.iterator]();
					const list = Array.isArray(room) ? room : room.read();
					const expected = app.numSubscribers(nativeTopic);
					let index = 0;
					let matched = 0;
					/** @type {Set<any> | null} */
					let visited = null;
					/** @type {Iterator<any> | null} */
					let fallbackIter = null;
					return {
						next() {
							if (fallbackIter === null) {
								while (index < list.length) {
									const ws = list[index++];
									let sub = false;
									try { sub = ws.isSubscribed(nativeTopic); } catch {}
									if (sub) {
										matched++;
										return { value: ws, done: false };
									}
								}
								if (matched >= expected) return { value: undefined, done: true };
								visited = new Set(list);
								fallbackIter = connections[Symbol.iterator]();
							}
							for (;;) {
								const step = fallbackIter.next();
								if (step.done) return step;
								if (!visited.has(step.value)) return step;
							}
						}
					};
				}
			};
		},

		any(topics) {
			if (attached !== connections.size) return connections;
			const result = new Set();
			for (const topic of topics) {
				const room = rooms.get(topic);
				if (room === undefined) continue;
				if (Array.isArray(room)) result.add(room[0]);
				else for (const ws of room.set) result.add(ws);
			}
			return result;
		},

		/**
		 * How many sockets hold `topic` logically. This is the recipient count of
		 * an egress charge. `app.numSubscribers` cannot serve it: the native read
		 * aborts the process on an app without a WebSocket route, and a walk
		 * delivers by the logical memberships counted here.
		 * @param {string} topic
		 */
		count(topic) {
			if (attached !== connections.size) {
				const states = /** @type {any} */ (globalThis)[REGISTRY_STATES_SLOT];
				let total = 0;
				for (const ws of connections) {
					try {
						const subs = ws.getUserData()?.[SUBSCRIPTIONS_SLOT];
						if (subs && subs.has(topic) && states?.get(subs) !== REGISTRY_SETTLED_STATE) total++;
					} catch { /* closed */ }
				}
				return total;
			}
			const room = rooms.get(topic);
			if (room === undefined) return 0;
			return Array.isArray(room) ? 1 : room.set.size;
		},

		get size() { return rooms.size; },

		/** Every topic a socket holds, as the keys of the live index. */
		topics() { return rooms; }
	};
}
